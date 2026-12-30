//! Minimal deterministic doubles for cross-module SQLite supervisor integration tests.

use machina_daemon::{
    agent_catalog::AgentCatalog,
    agent_sessions::{AdmittedCommand, Clock},
    session_driver::SessionDriver,
};
use machina_ipc_protocol::{
    Capabilities, CatalogEntry, CatalogQuery, CatalogReply, CommandFrame, ProtocolVersion,
    SessionCommand, SessionError, SessionEvent, SessionScope,
};
use serde::de::DeserializeOwned;
use serde_json::{Value, from_value, json};
use std::{
    collections::VecDeque,
    fmt,
    sync::{Arc, Mutex},
    time::Duration,
};

const COMPAT_TRACE: &str = include_str!("../../../../tests/compatibility/agent-sessions-v1.json");

#[derive(Debug)]
pub(crate) struct TestError(String);

impl TestError {
    pub(crate) fn msg(message: impl Into<String>) -> Self {
        Self(message.into())
    }
}

impl fmt::Display for TestError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for TestError {}

impl From<SessionError> for TestError {
    fn from(value: SessionError) -> Self {
        Self(format!("session error: {value:?}"))
    }
}

impl From<serde_json::Error> for TestError {
    fn from(value: serde_json::Error) -> Self {
        Self(format!("json error: {value}"))
    }
}

pub(crate) type TestResult<T = ()> = Result<T, TestError>;

pub(crate) fn decode<T: DeserializeOwned>(raw: Value) -> TestResult<T> {
    from_value(raw).map_err(|err| TestError::msg(format!("decode failed: {err}")))
}

pub(crate) fn command_kind(command: &SessionCommand) -> &'static str {
    match command {
        SessionCommand::Start { .. } => "start",
        SessionCommand::Resume { .. } => "resume",
        SessionCommand::SelectModel { .. } => "selectModel",
        SessionCommand::Submit { .. } => "submit",
        SessionCommand::Stop { .. } => "stop",
        SessionCommand::Permission { .. } => "permission",
        SessionCommand::Input { .. } => "input",
        SessionCommand::SaveDraft { .. } => "saveDraft",
    }
}

#[derive(Clone, Default)]
pub(crate) struct ManualClock;

impl Clock for ManualClock {
    fn now(&self) -> Duration {
        Duration::ZERO
    }
}

#[derive(Clone)]
pub(crate) struct ScriptedCatalog {
    entries: Arc<Mutex<Vec<CatalogEntry>>>,
}

impl ScriptedCatalog {
    pub(crate) fn new(entries: Vec<CatalogEntry>) -> Self {
        Self {
            entries: Arc::new(Mutex::new(entries)),
        }
    }
}

impl AgentCatalog for ScriptedCatalog {
    async fn discover(&self, query: CatalogQuery) -> Result<CatalogReply, SessionError> {
        let entries = self
            .entries
            .lock()
            .map_err(|_| SessionError::Unavailable)?
            .clone();
        Ok(CatalogReply { query, entries })
    }
}

struct DriverState {
    calls: Vec<CommandFrame>,
    events: VecDeque<Result<(SessionScope, SessionEvent), SessionError>>,
    fail_next_dispatch: Option<SessionError>,
}

#[derive(Clone)]
pub(crate) struct RecordingDriver {
    state: Arc<Mutex<DriverState>>,
}

impl RecordingDriver {
    pub(crate) fn new() -> Self {
        Self {
            state: Arc::new(Mutex::new(DriverState {
                calls: Vec::new(),
                events: VecDeque::new(),
                fail_next_dispatch: None,
            })),
        }
    }

    pub(crate) fn calls(&self) -> TestResult<Vec<CommandFrame>> {
        self.state
            .lock()
            .map(|guard| guard.calls.clone())
            .map_err(|_| TestError::msg("driver mutex poisoned"))
    }

    pub(crate) fn push_event(&self, scope: SessionScope, event: SessionEvent) -> TestResult<()> {
        self.state
            .lock()
            .map_err(|_| TestError::msg("driver mutex poisoned"))?
            .events
            .push_back(Ok((scope, event)));
        Ok(())
    }

    pub(crate) fn fail_next_dispatch(&self, error: SessionError) -> TestResult<()> {
        self.state
            .lock()
            .map_err(|_| TestError::msg("driver mutex poisoned"))?
            .fail_next_dispatch = Some(error);
        Ok(())
    }
}

impl SessionDriver for RecordingDriver {
    async fn dispatch(&self, command: AdmittedCommand) -> Result<(), SessionError> {
        let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
        guard.calls.push(command.frame().clone());
        if let Some(err) = guard.fail_next_dispatch.take() {
            return Err(err);
        }
        Ok(())
    }

    async fn next_event(&self) -> Result<(SessionScope, SessionEvent), SessionError> {
        let next = self
            .state
            .lock()
            .map_err(|_| SessionError::Unavailable)?
            .events
            .pop_front();
        next.unwrap_or(Err(SessionError::Interrupted))
    }
}

pub(crate) fn load_compat_trace() -> TestResult<Value> {
    Ok(serde_json::from_str(COMPAT_TRACE)?)
}

pub(crate) fn rich_catalog_entry() -> TestResult<CatalogEntry> {
    let trace = load_compat_trace()?;
    let reply: CatalogReply = decode(trace["catalog"].clone())?;
    reply
        .entries
        .into_iter()
        .next()
        .ok_or_else(|| TestError::msg("compat trace missing catalog entry"))
}

pub(crate) fn rich_scope(attempt: &str) -> TestResult<SessionScope> {
    let trace = load_compat_trace()?;
    let mut raw = trace["rich"]["scope"].clone();
    raw["attemptId"] = json!(attempt);
    decode(raw)
}

pub(crate) fn full_caps() -> Capabilities {
    Capabilities {
        resume: true,
        queue: true,
        steer: true,
        permissions: true,
        input: true,
        attachments: true,
        mcp: true,
        model_selection: true,
        effort: true,
        plans: true,
        context: true,
        child_work: true,
    }
}

pub(crate) fn cmd(scope: &SessionScope, command: Value) -> TestResult<CommandFrame> {
    decode(json!({
        "protocolVersion": ProtocolVersion,
        "scope": scope,
        "command": command,
    }))
}

pub(crate) fn ready_event(capabilities: Value, model: Value) -> TestResult<SessionEvent> {
    decode(json!({
        "kind": "ready",
        "capabilities": capabilities,
        "model": model,
    }))
}

pub(crate) fn submit_cmd(
    scope: &SessionScope,
    turn_id: &str,
    sub_id: &str,
    mode: &str,
    text: &str,
) -> TestResult<CommandFrame> {
    cmd(
        scope,
        json!({
            "kind": "submit",
            "turn": { "turnId": turn_id, "submissionId": sub_id },
            "mode": mode,
            "text": text,
            "attachments": []
        }),
    )
}

pub(crate) fn turn_event(turn_id: &str, sub_id: &str, update: Value) -> TestResult<SessionEvent> {
    decode(json!({
        "kind": "turn",
        "turn": { "turnId": turn_id, "submissionId": sub_id },
        "update": update,
    }))
}
