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

enum ActorMessage {
    Command(Box<CommandFrame>, oneshot::Sender<Result<(), SessionError>>),
    ExpireRequest(RequestId, oneshot::Sender<()>),
}

struct ToolCardState {
    title: String,
    status: ToolStatus,
    output: String,
}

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
    sessions: Mutex<HashMap<Conversation, mpsc::Sender<ActorMessage>>>,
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
            tools: HashMap::new(),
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
        tx.send(ActorMessage::Command(Box::new(frame.clone()), done))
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
    async fn cancel_expired_request(&self, scope: &SessionScope, request_id: &RequestId) {
        let key = Owner::from(scope).conversation;
        let tx = self.sessions.lock().await.get(&key).cloned();
        let Some(tx) = tx else {
            return;
        };
        let (done, rx) = oneshot::channel();
        if tx
            .send(ActorMessage::ExpireRequest(request_id.clone(), done))
            .await
            .is_ok()
        {
            let _settled = rx.await;
        }
    }
}

struct Actor {
    session: acp::Session,
    capabilities: Capabilities,
    events: mpsc::Sender<Event>,
    origin: SessionScope,
    active: Option<TurnRef>,
    pending: Option<acp::Request>,
    tools: HashMap<machina_domain::session::ToolCallId, ToolCardState>,
}

impl Actor {
    async fn run(mut self, mut commands: mpsc::Receiver<ActorMessage>) {
        loop {
            tokio::select! {
                message=commands.recv()=>{
                    let Some(message)=message else{return};
                    match message {
                        ActorMessage::Command(frame, done) => {
                            let result = self.execute(*frame).await;
                            let fatal = matches!(
                                result,
                                Err(ref err) if !matches!(err, SessionError::Stale | SessionError::Unsupported)
                            );
                            let _sent = done.send(result);
                            if fatal {
                                break;
                            }
                        }
                        ActorMessage::ExpireRequest(request_id, done) => {
                            let fatal = self.expire_request(&request_id).await.is_err();
                            let _sent = done.send(());
                            if fatal {
                                break;
                            }
                        }
                    }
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

    async fn expire_request(&mut self, request_id: &RequestId) -> Result<(), SessionError> {
        let should_cancel = self
            .pending
            .as_ref()
            .is_some_and(|pending| pending.id == request_id.0);
        if !should_cancel {
            return Ok(());
        }
        let Some(request) = self.pending.take() else {
            return Ok(());
        };
        match self.session.answer(&request, acp::Answer::Cancel).await {
            Ok(()) | Err(machina_acp_runtime::Failure::StaleRequest) => Ok(()),
            Err(error) => Err(map_failure(error)),
        }
    }

    async fn execute(&mut self, frame: CommandFrame) -> Result<(), SessionError> {
        match frame.command {
            SessionCommand::Submit { turn, text, .. } => {
                self.origin = frame.scope;
                self.session
                    .prompt((&turn).into(), acp::Prompt::text(&text))
                    .await
                    .map_err(map_failure)?;
                self.tools.clear();
                self.active = Some(turn);
            }
            SessionCommand::Stop { turn } => {
                if self.active.as_ref() != Some(&turn) {
                    return Err(SessionError::Stale);
                }
                self.session
                    .cancel(&(&turn).into(), Duration::from_secs(5))
                    .await
                    .map_err(map_failure)?;
                self.pending = None;
                self.tools.clear();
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
            self.tools.clear();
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
        let (update, extra_updates) = match event.update {
            Update::Text(delta) => (TurnUpdate::Text { delta }, Vec::new()),
            Update::UserText(_) | Update::ModelsChanged => return Ok(()),
            Update::Plan(_) if !self.capabilities.plans => return Ok(()),
            Update::Plan(steps) => (TurnUpdate::Plan { steps }, Vec::new()),
            Update::Tool(tool) => merge_tool_update(&mut self.tools, tool),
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
                (
                    TurnUpdate::PermissionRequested {
                        request_id,
                        tool_call_id: ToolCallId(tool),
                        action: title.unwrap_or_default(),
                        target: String::new(),
                    },
                    Vec::new(),
                )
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
                (
                    TurnUpdate::InputRequested {
                        request_id,
                        prompt: message,
                        choices,
                    },
                    Vec::new(),
                )
            }
            Update::Completed(reason) => (
                TurnUpdate::Completed {
                    reason: match reason {
                        acp::StopReason::EndTurn => StopReason::EndTurn,
                        acp::StopReason::Refusal => StopReason::Refusal,
                        acp::StopReason::MaxTokens => StopReason::MaxTokens,
                        acp::StopReason::MaxTurnRequests => StopReason::MaxTurnRequests,
                        acp::StopReason::Cancelled => StopReason::Cancelled,
                    },
                },
                Vec::new(),
            ),
        };
        self.emit(update).await?;
        for extra in extra_updates {
            self.emit(extra).await?;
        }
        Ok(())
    }
}

fn map_tool_status(status: acp::ToolStatus) -> ToolStatus {
    match status {
        acp::ToolStatus::Pending => ToolStatus::Pending,
        acp::ToolStatus::InProgress => ToolStatus::Running,
        acp::ToolStatus::Completed => ToolStatus::Completed,
        acp::ToolStatus::Failed => ToolStatus::Failed,
    }
}

fn format_diff_patch(before: Option<&str>, after: &str) -> String {
    let old_lines: Vec<&str> = before
        .map(|text| text.lines().collect())
        .unwrap_or_default();
    let new_lines: Vec<&str> = after.lines().collect();
    let old_start = usize::from(!old_lines.is_empty());
    let new_start = usize::from(!new_lines.is_empty());
    let mut lines = Vec::with_capacity(1 + old_lines.len() + new_lines.len());
    lines.push(format!(
        "@@ -{old_start},{} +{new_start},{} @@",
        old_lines.len(),
        new_lines.len()
    ));
    for line in old_lines {
        lines.push(format!("-{line}"));
    }
    for line in new_lines {
        lines.push(format!("+{line}"));
    }
    lines.join("\n")
}

fn merge_tool_update(
    tools: &mut HashMap<machina_domain::session::ToolCallId, ToolCardState>,
    tool: acp::ToolUpdate,
) -> (TurnUpdate, Vec<TurnUpdate>) {
    let key = tool.id;
    let tool_call_id = ToolCallId(key.clone());
    let state = tools.entry(key).or_insert_with(|| ToolCardState {
        title: String::new(),
        status: ToolStatus::Running,
        output: String::new(),
    });
    if let Some(title) = tool.title {
        state.title = title;
    }
    if let Some(status) = tool.status {
        state.status = map_tool_status(status);
    }
    let mut diffs = Vec::new();
    if let Some(items) = tool.content {
        if !items.output.is_empty() || items.diffs.is_empty() {
            state.output = items.output.join("\n");
        }
        for diff in items.diffs {
            diffs.push(TurnUpdate::Diff {
                tool_call_id: tool_call_id.clone(),
                path: diff.path.to_string_lossy().into_owned(),
                patch: format_diff_patch(diff.before.as_deref(), &diff.after),
            });
        }
    }
    (
        TurnUpdate::Tool {
            tool_call_id,
            title: state.title.clone(),
            status: state.status,
            output: state.output.clone(),
        },
        diffs,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn tool_id(raw: &str) -> Result<machina_domain::session::ToolCallId, &'static str> {
        machina_domain::session::ToolCallId::new(raw).map_err(|_| "invalid tool call id")
    }

    #[test]
    fn merges_partial_tool_patches_and_distinguishes_omitted_vs_empty_content()
    -> Result<(), &'static str> {
        let id = tool_id("call-1")?;
        let mut tools = HashMap::new();
        let (first, diffs) = merge_tool_update(
            &mut tools,
            acp::ToolUpdate {
                id: id.clone(),
                title: Some("Inspect".to_owned()),
                status: Some(acp::ToolStatus::Completed),
                content: Some(acp::ToolItems {
                    output: vec!["line 1".to_owned(), "line 2".to_owned()],
                    diffs: Vec::new(),
                }),
            },
        );
        assert!(diffs.is_empty());
        assert!(
            first
                == TurnUpdate::Tool {
                    tool_call_id: ToolCallId(id.clone()),
                    title: "Inspect".to_owned(),
                    status: ToolStatus::Completed,
                    output: "line 1\nline 2".to_owned(),
                }
        );

        let (status_only, _) = merge_tool_update(
            &mut tools,
            acp::ToolUpdate {
                id: id.clone(),
                title: None,
                status: Some(acp::ToolStatus::Failed),
                content: None,
            },
        );
        assert!(
            status_only
                == TurnUpdate::Tool {
                    tool_call_id: ToolCallId(id.clone()),
                    title: "Inspect".to_owned(),
                    status: ToolStatus::Failed,
                    output: "line 1\nline 2".to_owned(),
                }
        );

        let (content_only, _) = merge_tool_update(
            &mut tools,
            acp::ToolUpdate {
                id: id.clone(),
                title: None,
                status: None,
                content: Some(acp::ToolItems {
                    output: vec!["updated".to_owned()],
                    diffs: Vec::new(),
                }),
            },
        );
        assert!(
            content_only
                == TurnUpdate::Tool {
                    tool_call_id: ToolCallId(id.clone()),
                    title: "Inspect".to_owned(),
                    status: ToolStatus::Failed,
                    output: "updated".to_owned(),
                }
        );

        let (explicit_empty, _) = merge_tool_update(
            &mut tools,
            acp::ToolUpdate {
                id: id.clone(),
                title: None,
                status: None,
                content: Some(acp::ToolItems {
                    output: Vec::new(),
                    diffs: Vec::new(),
                }),
            },
        );
        assert!(
            explicit_empty
                == TurnUpdate::Tool {
                    tool_call_id: ToolCallId(id),
                    title: "Inspect".to_owned(),
                    status: ToolStatus::Failed,
                    output: String::new(),
                }
        );
        Ok(())
    }

    #[test]
    fn forwards_diff_only_tool_updates_without_erasing_prior_output() -> Result<(), &'static str> {
        let id = tool_id("edit-1")?;
        let mut tools = HashMap::new();
        let _ = merge_tool_update(
            &mut tools,
            acp::ToolUpdate {
                id: id.clone(),
                title: Some("Edit file".to_owned()),
                status: Some(acp::ToolStatus::Completed),
                content: Some(acp::ToolItems {
                    output: vec!["applied".to_owned()],
                    diffs: Vec::new(),
                }),
            },
        );
        let path = if cfg!(windows) {
            PathBuf::from("C:\\repo\\src\\lib.rs")
        } else {
            PathBuf::from("/repo/src/lib.rs")
        };
        let (tool, diffs) = merge_tool_update(
            &mut tools,
            acp::ToolUpdate {
                id: id.clone(),
                title: None,
                status: None,
                content: Some(acp::ToolItems {
                    output: Vec::new(),
                    diffs: vec![acp::Diff {
                        path: path.clone(),
                        before: Some("old".to_owned()),
                        after: "new".to_owned(),
                    }],
                }),
            },
        );
        assert!(
            tool == TurnUpdate::Tool {
                tool_call_id: ToolCallId(id.clone()),
                title: "Edit file".to_owned(),
                status: ToolStatus::Completed,
                output: "applied".to_owned(),
            }
        );
        assert!(
            diffs
                == vec![TurnUpdate::Diff {
                    tool_call_id: ToolCallId(id),
                    path: path.to_string_lossy().into_owned(),
                    patch: "@@ -1,1 +1,1 @@\n-old\n+new".to_owned(),
                }]
        );
        Ok(())
    }
}
