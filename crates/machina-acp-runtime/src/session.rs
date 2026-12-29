//! One execution-host ACP v1 connection per conversation attempt.
//! All paths and executable definitions come from the trusted host.
mod options;
mod updates;

use crate::{
    Agent, Failure, Handshake, Host, Tools,
    acp::{self, AgentRequest, ClientMethod, Incoming, Negotiated, Peer, SESSION_ID},
    limit, neutral_directory,
};
use machina_domain::session::{ExecutionHost, ModelId, RequestId, SessionId, SessionScope, Turn};
pub use options::{Attachment, HttpServer, Models, Prompt};
use serde::Deserialize;
use serde_json::Value;
use std::{path::Path, time::Duration};
use updates::Pending;
pub use updates::{
    Answer, Diff, Event, Request, StopReason, ToolItems, ToolStatus, ToolUpdate, Update,
};

pub struct Connection {
    peer: Peer,
    _scratch: tempfile::TempDir,
    scope: SessionScope,
    negotiated: Negotiated,
    budget: Duration,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Support {
    pub load: bool,
    pub resume: bool,
    pub images: bool,
    pub embedded_text: bool,
    pub http_mcp: bool,
    pub steering: bool,
}

pub enum Open {
    New,
    Load(SessionId),
    Resume(SessionId),
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PromptResult {
    stop_reason: StopReason,
}

fn local(host: &ExecutionHost) -> bool {
    match (host, Host::local()) {
        (ExecutionHost::Windows, Host::Windows)
        | (ExecutionHost::MacOS, Host::MacOS)
        | (ExecutionHost::Linux, Host::Linux) => true,
        (ExecutionHost::Wsl(id), Host::Wsl(local)) => local == id.as_str(),
        _ => false,
    }
}

impl Connection {
    pub async fn connect(
        agent: &Agent,
        tools: &Tools,
        scope: SessionScope,
        budget: Duration,
    ) -> Result<Self, Failure> {
        if !local(&scope.conversation.host) {
            return Err(Failure::WrongHost);
        }
        if scope.conversation.provider.as_str() != agent.id {
            return Err(Failure::UnexpectedAdapter);
        }
        limit(budget, async {
            let (scratch, dir) = neutral_directory()?;
            let (program, args) = tools.resolve(agent, &dir).await?;
            let mut peer = Peer::spawn(&program, &dir, args)?;
            let negotiated = acp::negotiate(agent, &mut peer, true).await?;
            Ok(Self {
                peer,
                _scratch: scratch,
                scope,
                negotiated,
                budget,
            })
        })
        .await
    }

    pub fn handshake(&self) -> &Handshake {
        &self.negotiated.handshake
    }
    pub fn support(&self) -> Support {
        let caps = &self.negotiated.capabilities;
        Support {
            load: caps.load_session,
            resume: caps.session_capabilities.resume.is_some(),
            images: caps.prompt_capabilities.image,
            embedded_text: caps.prompt_capabilities.embedded_context,
            http_mcp: caps.mcp_capabilities.http,
            steering: false,
        }
    }

    /// Check a known method without exposing arbitrary provider strings.
    pub fn supports_authentication(&self, method: &str) -> bool {
        self.negotiated.methods.iter().any(|m| m == method)
    }

    /// Only for an explicit host-selected agent method. Terminal auth stays
    /// outside Machina. No arguments, secrets or commands from the descriptor.
    pub async fn authenticate(mut self, method: &str) -> Result<Self, Failure> {
        if !self.supports_authentication(method) {
            return Err(Failure::Unsupported);
        }
        limit(self.budget, async {
            self.peer
                .request(AgentRequest::Authenticate { method_id: method })
                .await?;
            self.control(Control::Authenticate).await?;
            Ok(self)
        })
        .await
    }

    pub async fn open(
        mut self,
        dir: &Path,
        mode: Open,
        servers: &[HttpServer<'_>],
    ) -> Result<Session, Failure> {
        if !dir.is_absolute() || !dir.is_dir() {
            return Err(Failure::UnsafePath);
        }
        let cwd = dir.to_str().ok_or(Failure::UnsafePath)?;
        let mcp_servers = options::mcp(servers, &self.negotiated.capabilities)?;
        let mut history = Vec::new();
        let (request, control) = match &mode {
            Open::New => (AgentRequest::New { cwd, mcp_servers }, Control::New),
            Open::Load(id) if self.support().load => (
                AgentRequest::Load {
                    session_id: id.as_str(),
                    cwd,
                    mcp_servers,
                },
                Control::Load(id, &mut history),
            ),
            Open::Resume(id) if self.support().resume => (
                AgentRequest::Resume {
                    session_id: id.as_str(),
                    cwd,
                    mcp_servers,
                },
                Control::Existing(id),
            ),
            Open::Load(_) | Open::Resume(_) => return Err(Failure::Unsupported),
        };
        let result = limit(self.budget, async {
            self.peer.request(request).await?;
            self.control(control).await
        })
        .await?;
        let id = match mode {
            Open::Load(id) | Open::Resume(id) => {
                if result.get(SESSION_ID).is_some_and(|s| s != id.as_str()) {
                    return Err(Failure::WrongSession);
                }
                id
            }
            Open::New => SessionId::new(result[SESSION_ID].as_str().ok_or(Failure::Malformed)?)
                .map_err(|_| Failure::Malformed)?,
        };
        let models = Models::from_response(&result)?;
        Ok(Session {
            connection: self,
            id,
            models,
            history,
            active: None,
            pending: None,
            request_no: 0,
        })
    }

    async fn control(&mut self, operation: Control<'_>) -> Result<Value, Failure> {
        control_peer(&mut self.peer, operation).await
    }
}

async fn control_peer(peer: &mut Peer, mut operation: Control<'_>) -> Result<Value, Failure> {
    let mut models = Models::default();
    let mut announced = None;
    for _ in 0..256 {
        match peer.receive().await? {
            Incoming::Response(value) => {
                if let Some(id) = announced {
                    check_session(&value, &id)?;
                }
                return Ok(value);
            }
            Incoming::Call { id, method, params } => {
                if params.get(SESSION_ID).is_some() {
                    operation.check(&params, &mut announced)?;
                }
                peer.decline(id, method).await?;
            }
            Incoming::Extension => {}
            Incoming::SessionUpdate(params) => {
                operation.check(&params, &mut announced)?;
                match updates::decode(&params, &mut models)? {
                    // Session metadata may arrive before the setup response.
                    None | Some(Update::ModelsChanged) => {}
                    Some(update) => {
                        let Control::Load(_, history) = &mut operation else {
                            return Err(Failure::Malformed);
                        };
                        history.push(update);
                    }
                }
            }
        }
    }
    Err(Failure::Oversized)
}

/// Retires the peer if an async request/response exchange is dropped mid-flight.
struct PendingOp<'a> {
    peer: &'a mut Peer,
    armed: bool,
}

impl<'a> PendingOp<'a> {
    fn new(peer: &'a mut Peer) -> Self {
        Self { peer, armed: true }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for PendingOp<'_> {
    fn drop(&mut self) {
        if self.armed {
            self.peer.retire();
        }
    }
}

enum Control<'a> {
    Authenticate,
    New,
    Load(&'a SessionId, &'a mut Vec<Update>),
    Existing(&'a SessionId),
}

impl Control<'_> {
    fn check(&self, params: &Value, announced: &mut Option<SessionId>) -> Result<(), Failure> {
        match self {
            Self::Authenticate => Err(Failure::WrongSession),
            Self::Existing(id) | Self::Load(id, _) => check_session(params, id),
            Self::New => {
                if let Some(id) = announced {
                    return check_session(params, id);
                }
                let id = params[SESSION_ID].as_str().ok_or(Failure::WrongSession)?;
                *announced = Some(SessionId::new(id).map_err(|_| Failure::Malformed)?);
                Ok(())
            }
        }
    }
}

fn check_session(params: &Value, id: &SessionId) -> Result<(), Failure> {
    if params[SESSION_ID] != id.as_str() {
        return Err(Failure::WrongSession);
    }
    Ok(())
}

pub struct Session {
    connection: Connection,
    id: SessionId,
    models: Models,
    history: Vec<Update>,
    active: Option<Turn>,
    pending: Option<Pending>,
    request_no: u64,
}

impl Session {
    pub fn provider_session(&self) -> &SessionId {
        &self.id
    }
    pub fn models(&self) -> &Models {
        &self.models
    }
    /// Replay is separate from live events and never contains answerable requests.
    pub fn take_history(&mut self) -> Vec<Update> {
        std::mem::take(&mut self.history)
    }

    pub async fn select_model(&mut self, model: &ModelId) -> Result<(), Failure> {
        if self.active.is_some() {
            return Err(Failure::Busy);
        }
        if !self.models.available.contains(model) {
            return Err(Failure::Unsupported);
        }
        let config_id = self
            .models
            .config_id
            .as_deref()
            .ok_or(Failure::Unsupported)?;
        let prepared = self
            .connection
            .peer
            .prepare_request(AgentRequest::SetConfigOption {
                session_id: self.id.as_str(),
                config_id,
                value: model.as_str(),
            })?;
        let result = limit(self.connection.budget, async {
            let mut op = PendingOp::new(&mut self.connection.peer);
            op.peer.write_prepared(prepared).await?;
            let result = control_peer(op.peer, Control::Existing(&self.id)).await?;
            op.disarm();
            self.models = Models::from_response(&result)?;
            if self.models.current.as_ref() != Some(model) {
                return Err(Failure::Rejected);
            }
            Ok(())
        })
        .await;
        self.finish_io(result)
    }

    /// V1 has no standard live-steering method. Do not turn a steer into a second prompt.
    pub async fn prompt(&mut self, turn: Turn, prompt: Prompt<'_>) -> Result<(), Failure> {
        if self.active.is_some() {
            return Err(Failure::Busy);
        }
        let blocks = prompt.blocks(&self.connection.negotiated.capabilities)?;
        let prepared = self.connection.peer.prepare_request(AgentRequest::Prompt {
            session_id: self.id.as_str(),
            prompt: blocks,
        })?;
        let result = limit(
            self.connection.budget,
            self.connection.peer.write_prepared(prepared),
        )
        .await;
        self.finish_io(result)?;
        self.active = Some(turn);
        Ok(())
    }

    pub async fn next(&mut self) -> Result<Event, Failure> {
        let turn = self.active.clone().ok_or(Failure::StaleRequest)?;
        let result = limit(self.connection.budget, self.read_update(&turn, false)).await;
        let update = self.finish_io(result)?;
        Ok(Event {
            scope: self.connection.scope.clone(),
            turn,
            update,
        })
    }

    async fn read_update(&mut self, turn: &Turn, cancelling: bool) -> Result<Update, Failure> {
        loop {
            match self.connection.peer.receive().await? {
                Incoming::Response(value) => {
                    let reason = PromptResult::deserialize(value)
                        .map_err(|_| Failure::Malformed)?
                        .stop_reason;
                    if self.pending.is_some() || (cancelling && reason != StopReason::Cancelled) {
                        return Err(Failure::Malformed);
                    }
                    self.active = None;
                    return Ok(Update::Completed(reason));
                }
                Incoming::Extension => {}
                Incoming::SessionUpdate(params) => {
                    check_session(&params, &self.id)?;
                    if let Some(update) = updates::decode(&params, &mut self.models)? {
                        return Ok(update);
                    }
                }
                Incoming::Call { id, method, params } => {
                    if method != ClientMethod::Unknown || params.get(SESSION_ID).is_some() {
                        check_session(&params, &self.id)?;
                    }
                    if !cancelling && self.pending.is_none() {
                        self.request_no =
                            self.request_no.checked_add(1).ok_or(Failure::Oversized)?;
                        let request = Request {
                            scope: self.connection.scope.clone(),
                            turn: turn.clone(),
                            id: RequestId::new(self.request_no.to_string())
                                .map_err(|_| Failure::Malformed)?,
                        };
                        if let Some((pending, update)) =
                            Pending::parse(id.clone(), method, &params, request)?
                        {
                            self.pending = Some(pending);
                            return Ok(update);
                        }
                    }
                    self.connection.peer.decline(id, method).await?;
                }
            }
        }
    }

    pub async fn answer(&mut self, request: &Request, answer: Answer<'_>) -> Result<(), Failure> {
        if self.pending.as_ref().is_none_or(|p| p.request != *request) {
            return Err(Failure::StaleRequest);
        }
        let Some(pending) = self.pending.take() else {
            return Err(Failure::StaleRequest);
        };
        let reply = match pending.reply(answer) {
            Ok(reply) => reply,
            Err(error) => {
                self.pending = Some(pending);
                return Err(error);
            }
        };
        let result = limit(
            self.connection.budget,
            self.connection.peer.reply(&pending.rpc, reply),
        )
        .await;
        self.finish_io(result)
    }

    /// Stop only this turn. Retire the process on a missing or invalid terminal response.
    pub async fn cancel(&mut self, turn: &Turn, grace: Duration) -> Result<(), Failure> {
        if self.active.as_ref() != Some(turn) {
            return Err(Failure::StaleRequest);
        }
        let result = limit(grace, async {
            self.connection.peer.cancel(self.id.as_str()).await?;
            if let Some(pending) = self.pending.take() {
                self.connection
                    .peer
                    .reply(&pending.rpc, pending.reply(Answer::Cancel)?)
                    .await?;
            }
            // Peers can still send tool updates while they stop. Only the
            // correlated cancelled prompt response settles this operation.
            while !matches!(
                self.read_update(turn, true).await?,
                Update::Completed(StopReason::Cancelled)
            ) {}
            Ok(())
        })
        .await;
        self.finish_io(result)
    }

    fn finish_io<T>(&mut self, result: Result<T, Failure>) -> Result<T, Failure> {
        if result.is_err() {
            self.connection.peer.retire();
            self.pending = None;
            self.active = None;
        }
        result
    }
}
