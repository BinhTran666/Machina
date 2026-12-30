//! Shared deterministic test doubles for supervising agent sessions.
//! All doubles record chronological actions into a shared `CallLog` so tests
//! can assert ordering (claim -> persist -> dispatch) independently.

use machina_daemon::{
    agent_catalog::AgentCatalog,
    agent_sessions::{AdmittedCommand, AgentSessionService, Clock, SupervisorConfig},
    session_driver::SessionDriver,
    session_journal::{JournalOffset, JournalRecord, SessionJournal},
    transport::HostChannel,
};
use machina_domain::session::{Conversation, SessionScope as Owner};
use machina_ipc_protocol::{
    AttachmentId, Capabilities, CatalogEntry, CatalogQuery, CatalogReply, CommandFrame, Delivery,
    ProtocolVersion, SendMode, SessionCommand, SessionError, SessionEvent, SessionScope, TurnRef,
    TurnUpdate,
};
use serde_json::{Value, from_value, json};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    fmt,
    sync::{Arc, Mutex},
    time::Duration,
};

pub(crate) const COMPAT_TRACE: &str =
    include_str!("../../../../tests/compatibility/agent-sessions-v1.json");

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
pub(crate) type TestService =
    AgentSessionService<ScriptedCatalog, RecordingDriver, FaultInjectingJournal, ManualClock>;

pub(crate) fn decode<T: serde::de::DeserializeOwned>(raw: Value) -> TestResult<T> {
    from_value(raw).map_err(|err| TestError::msg(format!("decode failed: {err}")))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum CallEvent {
    Discover(CatalogQuery),
    Claim(Owner),
    Release(Owner),
    AppendIntent {
        owner: Owner,
        kind: &'static str,
    },
    AppendEvent {
        owner: Owner,
        sequence: u32,
    },
    Dispatch {
        scope: SessionScope,
        kind: &'static str,
    },
    DriverNextEvent,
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
pub(crate) struct CallLog(Arc<Mutex<Vec<CallEvent>>>);

impl CallLog {
    pub(crate) fn record(&self, event: CallEvent) -> Result<(), SessionError> {
        self.0
            .lock()
            .map_err(|_| SessionError::Unavailable)?
            .push(event);
        Ok(())
    }

    pub(crate) fn snapshot(&self) -> TestResult<Vec<CallEvent>> {
        self.0
            .lock()
            .map(|guard| guard.clone())
            .map_err(|_| TestError::msg("call log mutex poisoned"))
    }
}

#[derive(Clone, Default)]
pub(crate) struct ManualClock(Arc<Mutex<Duration>>);

impl ManualClock {
    pub(crate) fn advance(&self, delta: Duration) -> TestResult<()> {
        let mut guard = self
            .0
            .lock()
            .map_err(|_| TestError::msg("clock mutex poisoned"))?;
        *guard = guard.saturating_add(delta);
        Ok(())
    }
}

impl Clock for ManualClock {
    fn now(&self) -> Duration {
        self.0.lock().map_or(Duration::ZERO, |guard| *guard)
    }
}

struct CatalogState {
    entries: Vec<CatalogEntry>,
    override_reply: Option<CatalogReply>,
}

#[derive(Clone)]
pub(crate) struct ScriptedCatalog {
    state: Arc<Mutex<CatalogState>>,
    log: CallLog,
}

impl ScriptedCatalog {
    pub(crate) fn new(entries: Vec<CatalogEntry>, log: CallLog) -> Self {
        Self {
            state: Arc::new(Mutex::new(CatalogState {
                entries,
                override_reply: None,
            })),
            log,
        }
    }

    pub(crate) fn set_entries(&self, entries: Vec<CatalogEntry>) -> TestResult<()> {
        self.state
            .lock()
            .map_err(|_| TestError::msg("catalog mutex poisoned"))?
            .entries = entries;
        Ok(())
    }

    pub(crate) fn set_override_reply(&self, reply: Option<CatalogReply>) -> TestResult<()> {
        self.state
            .lock()
            .map_err(|_| TestError::msg("catalog mutex poisoned"))?
            .override_reply = reply;
        Ok(())
    }
}

impl AgentCatalog for ScriptedCatalog {
    async fn discover(&self, query: CatalogQuery) -> Result<CatalogReply, SessionError> {
        self.log.record(CallEvent::Discover(query.clone()))?;
        let guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
        if let Some(reply) = guard.override_reply.clone() {
            return Ok(reply);
        }
        Ok(CatalogReply {
            query,
            entries: guard.entries.clone(),
        })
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
    log: CallLog,
}

impl RecordingDriver {
    pub(crate) fn new(log: CallLog) -> Self {
        Self {
            state: Arc::new(Mutex::new(DriverState {
                calls: Vec::new(),
                events: VecDeque::new(),
                fail_next_dispatch: None,
            })),
            log,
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
        let frame = command.frame().clone();
        let kind = command_kind(&frame.command);
        self.log.record(CallEvent::Dispatch {
            scope: frame.scope.clone(),
            kind,
        })?;
        let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
        guard.calls.push(frame);
        if let Some(err) = guard.fail_next_dispatch.take() {
            return Err(err);
        }
        Ok(())
    }

    async fn next_event(&self) -> Result<(SessionScope, SessionEvent), SessionError> {
        self.log.record(CallEvent::DriverNextEvent)?;
        let next = self
            .state
            .lock()
            .map_err(|_| SessionError::Unavailable)?
            .events
            .pop_front();
        next.unwrap_or(Err(SessionError::Interrupted))
    }
}

#[derive(Clone, PartialEq, Eq)]
struct RecordedSubmission {
    turn: TurnRef,
    mode: SendMode,
    text: String,
    attachments: Vec<AttachmentId>,
    delivery: Delivery,
}

struct JournalState {
    records: Vec<JournalRecord>,
    owners: HashMap<Conversation, Owner>,
    blocked_owners: HashSet<Conversation>,
    submissions: HashMap<(Conversation, String), RecordedSubmission>,
    fail_next_intent: Option<SessionError>,
}

#[derive(Clone)]
pub(crate) struct FaultInjectingJournal {
    state: Arc<Mutex<JournalState>>,
    log: CallLog,
}

impl FaultInjectingJournal {
    pub(crate) fn new(log: CallLog) -> Self {
        Self {
            state: Arc::new(Mutex::new(JournalState {
                records: Vec::new(),
                owners: HashMap::new(),
                blocked_owners: HashSet::new(),
                submissions: HashMap::new(),
                fail_next_intent: None,
            })),
            log,
        }
    }

    pub(crate) fn records(&self) -> TestResult<Vec<JournalRecord>> {
        self.state
            .lock()
            .map(|guard| guard.records.clone())
            .map_err(|_| TestError::msg("journal mutex poisoned"))
    }

    pub(crate) fn seed_record(&self, record: JournalRecord) -> TestResult<()> {
        self.state
            .lock()
            .map_err(|_| TestError::msg("journal mutex poisoned"))?
            .records
            .push(record);
        Ok(())
    }

    pub(crate) fn claim_externally(&self, owner: Owner) -> TestResult<()> {
        self.state
            .lock()
            .map_err(|_| TestError::msg("journal mutex poisoned"))?
            .owners
            .insert(owner.conversation.clone(), owner);
        Ok(())
    }

    pub(crate) fn active_owner(&self, conversation: &Conversation) -> TestResult<Option<Owner>> {
        Ok(self
            .state
            .lock()
            .map_err(|_| TestError::msg("journal mutex poisoned"))?
            .owners
            .get(conversation)
            .cloned())
    }

    pub(crate) fn fail_next_intent(&self, error: SessionError) -> TestResult<()> {
        self.state
            .lock()
            .map_err(|_| TestError::msg("journal mutex poisoned"))?
            .fail_next_intent = Some(error);
        Ok(())
    }

    pub(crate) fn block_conversation(
        &self,
        conversation: Conversation,
        blocked: bool,
    ) -> TestResult<()> {
        let mut guard = self
            .state
            .lock()
            .map_err(|_| TestError::msg("journal mutex poisoned"))?;
        if blocked {
            guard.blocked_owners.insert(conversation);
        } else {
            guard.blocked_owners.remove(&conversation);
        }
        Ok(())
    }
}

impl SessionJournal for FaultInjectingJournal {
    async fn claim(&self, owner: &Owner) -> Result<(), SessionError> {
        self.log.record(CallEvent::Claim(owner.clone()))?;
        let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
        if let Some(current) = guard.owners.get(&owner.conversation)
            && current != owner
        {
            return Err(SessionError::Conflict);
        }
        guard
            .owners
            .insert(owner.conversation.clone(), owner.clone());
        Ok(())
    }

    async fn append(&self, owner: &Owner, record: JournalRecord) -> Result<(), SessionError> {
        match &record {
            JournalRecord::Intent(cmd) => self.log.record(CallEvent::AppendIntent {
                owner: owner.clone(),
                kind: command_kind(&cmd.command),
            })?,
            JournalRecord::Event(ev) => self.log.record(CallEvent::AppendEvent {
                owner: owner.clone(),
                sequence: ev.sequence.0.get(),
            })?,
        }
        let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
        if guard.owners.get(&owner.conversation) != Some(owner) {
            return Err(SessionError::Conflict);
        }
        if guard.blocked_owners.contains(&owner.conversation) {
            return Err(SessionError::Unavailable);
        }
        if matches!(record, JournalRecord::Intent(_))
            && let Some(err) = guard.fail_next_intent.take()
        {
            return Err(err);
        }
        enforce_fake_submission_rules(&mut guard.submissions, &owner.conversation, &record)?;
        guard.records.push(record);
        Ok(())
    }

    async fn read(
        &self,
        conversation: &Conversation,
        after: JournalOffset,
        limit: u32,
    ) -> Result<Vec<JournalRecord>, SessionError> {
        let guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
        let matching: Vec<JournalRecord> = guard
            .records
            .iter()
            .filter(|record| {
                let scope = match record {
                    JournalRecord::Intent(cmd) => &cmd.scope,
                    JournalRecord::Event(ev) => &ev.scope,
                };
                Owner::from(scope).conversation == *conversation
            })
            .skip(usize::try_from(after.0).map_err(|_| SessionError::Invalid)?)
            .take(limit as usize)
            .cloned()
            .collect();
        Ok(matching)
    }

    async fn release(&self, owner: &Owner) -> Result<(), SessionError> {
        self.log.record(CallEvent::Release(owner.clone()))?;
        let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
        if guard.owners.get(&owner.conversation) == Some(owner) {
            guard.owners.remove(&owner.conversation);
        }
        Ok(())
    }

    async fn rotate_lease(&self, current: &Owner, next: &Owner) -> Result<(), SessionError> {
        if current.conversation != next.conversation {
            return Err(SessionError::Stale);
        }
        if current.attempt == next.attempt {
            return Err(SessionError::Conflict);
        }
        let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
        if guard.owners.get(&current.conversation) != Some(current) {
            return Err(SessionError::Stale);
        }
        let next_attempt_seen = guard.records.iter().any(|record| {
            let scope = match record {
                JournalRecord::Intent(cmd) => &cmd.scope,
                JournalRecord::Event(ev) => &ev.scope,
            };
            Owner::from(scope) == *next
        });
        if next_attempt_seen {
            return Err(SessionError::Stale);
        }
        guard.owners.insert(next.conversation.clone(), next.clone());
        Ok(())
    }
}

pub(crate) struct TestHarness {
    pub(crate) service: TestService,
    pub(crate) catalog: ScriptedCatalog,
    pub(crate) driver: RecordingDriver,
    pub(crate) journal: FaultInjectingJournal,
    pub(crate) clock: ManualClock,
    pub(crate) log: CallLog,
}

impl TestHarness {
    pub(crate) fn new(config: SupervisorConfig, entries: Vec<CatalogEntry>) -> Self {
        let log = CallLog::default();
        let catalog = ScriptedCatalog::new(entries, log.clone());
        let driver = RecordingDriver::new(log.clone());
        let journal = FaultInjectingJournal::new(log.clone());
        let clock = ManualClock::default();
        let service = AgentSessionService::new(
            config,
            catalog.clone(),
            driver.clone(),
            journal.clone(),
            clock.clone(),
        );
        Self {
            service,
            catalog,
            driver,
            journal,
            clock,
            log,
        }
    }

    pub(crate) async fn start_ready(
        &self,
        scope: &SessionScope,
        caps: Capabilities,
        model: Value,
    ) -> TestResult<()> {
        let start = cmd(
            scope,
            json!({ "kind": "start", "model": model, "mcpServers": [] }),
        )?;
        self.service.submit(start).await?;
        self.driver.push_event(
            scope.clone(),
            ready_event(serde_json::to_value(caps)?, model)?,
        )?;
        let _ready = self.service.next(scope, 0).await?;
        Ok(())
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

pub(crate) fn scope_with(
    session_id: &str,
    profile_id: u32,
    attempt_id: &str,
) -> TestResult<SessionScope> {
    let trace = load_compat_trace()?;
    let mut raw = trace["rich"]["scope"].clone();
    raw["sessionId"] = json!(session_id);
    raw["profileId"] = json!(profile_id);
    raw["attemptId"] = json!(attempt_id);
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

fn enforce_fake_submission_rules(
    submissions: &mut HashMap<(Conversation, String), RecordedSubmission>,
    conversation: &Conversation,
    record: &JournalRecord,
) -> Result<(), SessionError> {
    match record {
        JournalRecord::Intent(CommandFrame {
            command:
                SessionCommand::Submit {
                    turn,
                    mode,
                    text,
                    attachments,
                },
            ..
        }) => {
            let key = (
                conversation.clone(),
                turn.submission_id.0.as_str().to_owned(),
            );
            if let Some(existing) = submissions.get_mut(&key) {
                let valid_promotion = existing.mode == SendMode::Queue
                    && existing.delivery == Delivery::Queued
                    && *mode == SendMode::Send
                    && existing.turn == *turn
                    && existing.text == *text
                    && existing.attachments == *attachments;
                let valid_retry = existing.mode == SendMode::Send
                    && existing.delivery == Delivery::NotSent
                    && *mode == SendMode::Send
                    && existing.turn == *turn
                    && existing.text == *text
                    && existing.attachments == *attachments;
                if !valid_promotion && !valid_retry {
                    return Err(SessionError::Conflict);
                }
                existing.mode = SendMode::Send;
                existing.delivery = Delivery::Unconfirmed;
                existing.text.clone_from(text);
                existing.attachments.clone_from(attachments);
            } else {
                let delivery = if *mode == SendMode::Queue {
                    Delivery::Queued
                } else {
                    Delivery::Unconfirmed
                };
                submissions.insert(
                    key,
                    RecordedSubmission {
                        turn: turn.clone(),
                        mode: *mode,
                        text: text.clone(),
                        attachments: attachments.clone(),
                        delivery,
                    },
                );
            }
        }
        JournalRecord::Event(frame) => {
            if let SessionEvent::Turn {
                turn,
                update: TurnUpdate::Delivery { state },
            } = &frame.event
            {
                let key = (
                    conversation.clone(),
                    turn.submission_id.0.as_str().to_owned(),
                );
                if let Some(existing) = submissions.get_mut(&key)
                    && (*state == Delivery::Acknowledged
                        || existing.delivery != Delivery::Acknowledged)
                {
                    existing.delivery = *state;
                }
            }
        }
        JournalRecord::Intent(_) => {}
    }
    Ok(())
}
