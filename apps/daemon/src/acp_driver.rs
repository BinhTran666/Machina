//! One actor owns each stdio connection, including its pending ACP request.
use crate::agent_catalog::{HostAgentCatalog, RuntimeProbe};
use crate::{agent_sessions::AdmittedCommand, session_driver::SessionDriver};
use machina_acp_runtime::{AGENTS, session as acp};
use machina_domain::session::{Conversation, SessionScope as Owner};
use machina_ipc_protocol::{
    Capabilities, CommandFrame, PermissionDecision, RequestId, SessionCommand, SessionError,
    SessionEvent, SessionScope, StopReason, ToolCallId, ToolStatus, TurnRef, TurnUpdate,
};
use std::sync::Arc;
use std::{collections::HashMap, path::PathBuf, time::Duration};
use tokio::sync::{Mutex, mpsc, oneshot};

type Event = (SessionScope, SessionEvent);
type Dispatch = (CommandFrame, oneshot::Sender<Result<(), SessionError>>);

pub(crate) fn capabilities() -> Capabilities {
    Capabilities {
        queue: true,
        resume: true,
        permissions: true,
        input: true,
        plans: true,
        ..Capabilities::default()
    }
}

pub(crate) struct Driver {
    catalog: Arc<HostAgentCatalog<RuntimeProbe>>,
    directory: PathBuf,
    sessions: Mutex<HashMap<Conversation, mpsc::Sender<Dispatch>>>,
    events: mpsc::Sender<Event>,
    receiver: Mutex<mpsc::Receiver<Event>>,
}

impl Driver {
    pub(crate) fn new(catalog: Arc<HostAgentCatalog<RuntimeProbe>>, directory: PathBuf) -> Self {
        let (events, receiver) = mpsc::channel(256);
        Self {
            catalog,
            directory,
            sessions: Mutex::default(),
            events,
            receiver: Mutex::new(receiver),
        }
    }

    async fn open(&self, scope: SessionScope) -> Result<(), SessionError> {
        let owner = Owner::from(&scope);
        let (profile, launch) = self.catalog.launch_profile(&scope)?;
        let agent = AGENTS
            .iter()
            .copied()
            .find(|agent| agent.id == launch.provider_id.0.as_str())
            .ok_or(SessionError::Unsupported)?;
        let connection = acp::Connection::connect(
            agent,
            profile.tools(),
            owner.clone(),
            Duration::from_secs(60),
        )
        .await
        .map_err(map_failure)?;
        let session = connection
            .open(&self.directory, acp::Open::New, &[])
            .await
            .map_err(map_failure)?;
        let (tx, rx) = mpsc::channel(8);
        let mut sessions = self.sessions.lock().await;
        sessions.retain(|_, sender| !sender.is_closed());
        if sessions.contains_key(&owner.conversation) {
            return Err(SessionError::Conflict);
        }
        sessions.insert(owner.conversation, tx);
        drop(sessions);
        let actor = Actor {
            session,
            capabilities: launch.capabilities,
            events: self.events.clone(),
            origin: scope.clone(),
            active: None,
            pending: None,
        };
        tokio::spawn(actor.run(rx));
        self.events
            .send((
                scope,
                SessionEvent::Ready {
                    capabilities: launch.capabilities,
                    model: None,
                },
            ))
            .await
            .map_err(|_| SessionError::Interrupted)
    }
}

fn map_failure(error: machina_acp_runtime::Failure) -> SessionError {
    use machina_acp_runtime::Failure;
    match error {
        Failure::AuthenticationRequired => SessionError::AuthenticationRequired,
        Failure::Timeout => SessionError::Timeout,
        Failure::Unsupported => SessionError::Unsupported,
        Failure::StaleRequest | Failure::WrongSession | Failure::WrongHost => SessionError::Stale,
        Failure::NotChecked
        | Failure::UnexpectedAdapter
        | Failure::MissingExecutable
        | Failure::MissingAdapter
        | Failure::UnsafePath
        | Failure::Unavailable
        | Failure::UnknownVersion
        | Failure::IncompatibleProtocol
        | Failure::Malformed
        | Failure::Oversized
        | Failure::UnmatchedResponse
        | Failure::Rejected
        | Failure::Exited
        | Failure::Cancelled
        | Failure::Busy => SessionError::Interrupted,
    }
}

impl SessionDriver for Driver {
    async fn dispatch(&self, command: AdmittedCommand) -> Result<(), SessionError> {
        let frame = command.frame();
        if matches!(frame.command, SessionCommand::Start { .. }) {
            return self.open(frame.scope.clone()).await;
        }
        // A new process cannot resume from a desktop ID. Only the supervisor can
        // reattach to a surviving session, without dispatching another prompt.
        if matches!(frame.command, SessionCommand::Resume { .. }) {
            return Err(SessionError::Unsupported);
        }
        let key = Owner::from(&frame.scope).conversation;
        let tx = self
            .sessions
            .lock()
            .await
            .get(&key)
            .cloned()
            .ok_or(SessionError::Interrupted)?;
        let (done, rx) = oneshot::channel();
        tx.send((frame.clone(), done))
            .await
            .map_err(|_| SessionError::Interrupted)?;
        rx.await.map_err(|_| SessionError::Interrupted)?
    }
    async fn next_event(&self) -> Result<Event, SessionError> {
        self.receiver
            .lock()
            .await
            .recv()
            .await
            .ok_or(SessionError::Interrupted)
    }
}

struct Actor {
    session: acp::Session,
    capabilities: Capabilities,
    events: mpsc::Sender<Event>,
    origin: SessionScope,
    active: Option<TurnRef>,
    pending: Option<acp::Request>,
}

impl Actor {
    async fn run(mut self, mut commands: mpsc::Receiver<Dispatch>) {
        loop {
            tokio::select! {
                command=commands.recv()=>{
                    let Some((frame,done))=command else{return};
                    let result=self.execute(frame).await;
                    let failed=result.is_err();
                    let _sent=done.send(result);
                    if failed{break;}
                }
                update=self.session.next(),if self.active.is_some()=>{
                    let Ok(event)=update else{break};
                    if self.forward(event).await.is_err(){break;}
                }
            }
        }
        commands.close();
        let _sent = self
            .events
            .send((
                self.origin,
                SessionEvent::Error {
                    error: SessionError::Interrupted,
                },
            ))
            .await;
    }

    async fn execute(&mut self, frame: CommandFrame) -> Result<(), SessionError> {
        match frame.command {
            SessionCommand::Submit { turn, text, .. } => {
                self.origin = frame.scope;
                self.session
                    .prompt((&turn).into(), acp::Prompt::text(&text))
                    .await
                    .map_err(map_failure)?;
                self.active = Some(turn);
            }
            SessionCommand::Stop { turn } => {
                self.session
                    .cancel(&(&turn).into(), Duration::from_secs(5))
                    .await
                    .map_err(map_failure)?;
                self.pending = None;
                self.emit(TurnUpdate::Completed {
                    reason: StopReason::Cancelled,
                })
                .await?;
            }
            SessionCommand::Permission {
                request_id,
                decision,
                ..
            } => {
                let answer = match decision {
                    PermissionDecision::AllowOnce => acp::Answer::AllowOnce,
                    PermissionDecision::Deny => acp::Answer::Deny,
                    PermissionDecision::Dismiss => acp::Answer::Cancel,
                };
                self.answer(&request_id, answer).await?;
                self.emit(TurnUpdate::PermissionResolved {
                    request_id,
                    decision,
                })
                .await?;
            }
            SessionCommand::Input {
                request_id, answer, ..
            } => {
                self.answer(&request_id, acp::Answer::Input(&answer))
                    .await?;
                self.emit(TurnUpdate::InputResolved { request_id }).await?;
            }
            SessionCommand::Start { .. }
            | SessionCommand::Resume { .. }
            | SessionCommand::SaveDraft { .. }
            | SessionCommand::SelectModel { .. } => return Err(SessionError::Unsupported),
        }
        Ok(())
    }

    async fn answer(
        &mut self,
        id: &RequestId,
        answer: acp::Answer<'_>,
    ) -> Result<(), SessionError> {
        let request = self
            .pending
            .take()
            .filter(|r| r.id == id.0)
            .ok_or(SessionError::Stale)?;
        self.session
            .answer(&request, answer)
            .await
            .map_err(map_failure)
    }

    async fn emit(&mut self, update: TurnUpdate) -> Result<(), SessionError> {
        let turn = self.active.clone().ok_or(SessionError::Stale)?;
        if matches!(update, TurnUpdate::Completed { .. }) {
            self.active = None;
        }
        self.events
            .send((self.origin.clone(), SessionEvent::Turn { turn, update }))
            .await
            .map_err(|_| SessionError::Interrupted)
    }

    async fn forward(&mut self, event: acp::Event) -> Result<(), SessionError> {
        if event.scope.conversation != Owner::from(&self.origin).conversation
            || !self.active.as_ref().is_some_and(|t| event.turn == t.into())
        {
            return Err(SessionError::Stale);
        }
        use acp::Update;
        let update = match event.update {
            Update::Text(delta) => TurnUpdate::Text { delta },
            Update::UserText(_) | Update::ModelsChanged => return Ok(()),
            Update::Plan(_) if !self.capabilities.plans => return Ok(()),
            Update::Plan(steps) => TurnUpdate::Plan { steps },
            Update::Tool(tool) => TurnUpdate::Tool {
                tool_call_id: ToolCallId(tool.id),
                title: tool.title.unwrap_or_default(),
                status: match tool.status {
                    Some(acp::ToolStatus::Pending) => ToolStatus::Pending,
                    Some(acp::ToolStatus::InProgress) | None => ToolStatus::Running,
                    Some(acp::ToolStatus::Completed) => ToolStatus::Completed,
                    Some(acp::ToolStatus::Failed) => ToolStatus::Failed,
                },
                output: tool
                    .content
                    .map(|items| items.output.join("\n"))
                    .unwrap_or_default(),
            },
            Update::Permission {
                request,
                tool,
                title,
                can_allow_once,
            } => {
                let request_id = RequestId(request.id.clone());
                if !self.capabilities.permissions || !can_allow_once {
                    self.session
                        .answer(&request, acp::Answer::Cancel)
                        .await
                        .map_err(map_failure)?;
                    return Ok(());
                }
                self.pending = Some(request);
                TurnUpdate::PermissionRequested {
                    request_id,
                    tool_call_id: ToolCallId(tool),
                    action: title.unwrap_or_default(),
                    target: String::new(),
                }
            }
            Update::Question {
                request,
                message,
                choices,
            } => {
                if !self.capabilities.input {
                    self.session
                        .answer(&request, acp::Answer::Cancel)
                        .await
                        .map_err(map_failure)?;
                    return Ok(());
                }
                let request_id = RequestId(request.id.clone());
                self.pending = Some(request);
                TurnUpdate::InputRequested {
                    request_id,
                    prompt: message,
                    choices,
                }
            }
            Update::Completed(reason) => TurnUpdate::Completed {
                reason: match reason {
                    acp::StopReason::EndTurn => StopReason::EndTurn,
                    acp::StopReason::Refusal => StopReason::Refusal,
                    acp::StopReason::MaxTokens => StopReason::MaxTokens,
                    acp::StopReason::MaxTurnRequests => StopReason::MaxTurnRequests,
                    acp::StopReason::Cancelled => StopReason::Cancelled,
                },
            },
        };
        self.emit(update).await
    }
}
