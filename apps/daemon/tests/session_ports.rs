//! Reference composition for teams implementing one port at a time.
//! The scripted peer supplies observations. Expected host behavior is asserted
//! separately, including dispatch counts on the rejection paths.
use machina_daemon::{
    agent_catalog::AgentCatalog,
    agent_sessions::{Admission, AdmittedCommand, Pending},
    session_driver::SessionDriver,
    session_journal::{JournalOffset, JournalRecord, SessionJournal},
    transport::HostChannel,
};
use machina_domain::session::{Conversation, SessionScope as Owner};
use machina_ipc_protocol::*;
use serde_json::{Value, from_value, json};
use std::{collections::VecDeque, sync::Mutex};

const TRACE: &str = include_str!("../../../tests/compatibility/agent-sessions-v1.json");
type Result<T> = std::result::Result<T, SessionError>;

struct Catalog(CatalogReply);
impl AgentCatalog for Catalog {
    async fn discover(&self, query: CatalogQuery) -> Result<CatalogReply> {
        if query != self.0.query {
            return Err(SessionError::Stale);
        }
        Ok(self.0.clone())
    }
}

#[derive(Default)]
struct Peer {
    calls: Mutex<Vec<CommandFrame>>,
    updates: Mutex<VecDeque<(SessionScope, SessionEvent)>>,
}

impl SessionDriver for Peer {
    async fn dispatch(&self, command: AdmittedCommand) -> Result<()> {
        self.calls
            .lock()
            .map_err(|_| SessionError::Unavailable)?
            .push(command.frame().clone());
        Ok(())
    }
    async fn next_event(&self) -> Result<(SessionScope, SessionEvent)> {
        self.updates
            .lock()
            .map_err(|_| SessionError::Unavailable)?
            .pop_front()
            .ok_or(SessionError::Interrupted)
    }
}

#[derive(Default)]
struct MemoryJournal(Mutex<Vec<JournalRecord>>);
impl SessionJournal for MemoryJournal {
    async fn claim(&self, _: &Owner) -> Result<()> {
        Ok(())
    }
    async fn release(&self, _: &Owner) -> Result<()> {
        Ok(())
    }
    async fn append(&self, _: &Owner, record: JournalRecord) -> Result<()> {
        self.0
            .lock()
            .map_err(|_| SessionError::Unavailable)?
            .push(record);
        Ok(())
    }
    async fn read(
        &self,
        _: &Conversation,
        after: JournalOffset,
        limit: u32,
    ) -> Result<Vec<JournalRecord>> {
        Ok(self
            .0
            .lock()
            .map_err(|_| SessionError::Unavailable)?
            .iter()
            .skip(usize::try_from(after.0).map_err(|_| SessionError::Invalid)?)
            .take(limit as usize)
            .cloned()
            .collect())
    }
}

struct TestHost<C, D, J> {
    catalog: C,
    driver: D,
    journal: J,
    scope: SessionScope,
    effective: Capabilities,
    request: Option<(TurnRef, TurnUpdate)>,
}

impl<C: AgentCatalog, D: SessionDriver, J: SessionJournal> AgentCatalog for TestHost<C, D, J> {
    async fn discover(&self, query: CatalogQuery) -> Result<CatalogReply> {
        self.catalog.discover(query).await
    }
}

impl<C: AgentCatalog, D: SessionDriver, J: SessionJournal> HostChannel for TestHost<C, D, J> {
    async fn submit(&self, command: CommandFrame) -> Result<()> {
        let context = Admission {
            scope: &self.scope,
            effective: self.effective,
            active: self.request.as_ref().map(|(turn, _)| turn),
            pending: self.request.as_ref().and_then(|(_, update)| match update {
                TurnUpdate::PermissionRequested { request_id, .. } => {
                    Some(Pending::Permission(request_id))
                }
                TurnUpdate::InputRequested { request_id, .. } => Some(Pending::Input(request_id)),
                TurnUpdate::Delivery { .. }
                | TurnUpdate::Text { .. }
                | TurnUpdate::Tool { .. }
                | TurnUpdate::Diff { .. }
                | TurnUpdate::Plan { .. }
                | TurnUpdate::Context { .. }
                | TurnUpdate::ChildWork { .. }
                | TurnUpdate::PermissionResolved { .. }
                | TurnUpdate::InputResolved { .. }
                | TurnUpdate::Completed { .. }
                | TurnUpdate::Failed { .. } => None,
            }),
        };
        let checked = context.admit(command)?;
        self.journal
            .append(
                &Owner::from(&self.scope),
                JournalRecord::Intent(checked.frame().clone()),
            )
            .await?;
        self.driver.dispatch(checked).await
    }

    async fn next(&self, scope: &SessionScope, after: u32) -> Result<EventFrame> {
        let (origin, event) = self.driver.next_event().await?;
        let order = after
            .checked_add(1)
            .and_then(std::num::NonZeroU32::new)
            .ok_or(SessionError::Invalid)?;
        let frame = EventFrame {
            protocol_version: ProtocolVersion,
            scope: origin,
            sequence: EventOrder(order),
            event,
        };
        if scope != &self.scope || !frame.is_next(&self.scope, after) {
            return Err(SessionError::Stale);
        }
        self.journal
            .append(&Owner::from(scope), JournalRecord::Event(frame.clone()))
            .await?;
        Ok(frame)
    }
}

fn decode<T: serde::de::DeserializeOwned>(raw: Value) -> Result<T> {
    from_value(raw).map_err(|_| SessionError::Invalid)
}

fn host(trace: &Value) -> Result<TestHost<Catalog, Peer, MemoryJournal>> {
    let catalog: CatalogReply = decode(trace["catalog"].clone())?;
    Ok(TestHost {
        effective: catalog.entries[0].capabilities,
        catalog: Catalog(catalog),
        driver: Peer::default(),
        journal: MemoryJournal::default(),
        scope: decode(trace["rich"]["scope"].clone())?,
        request: None,
    })
}

#[tokio::test(flavor = "current_thread")]
async fn exchange_on_injected_ports_preserves_order_and_decisions() -> Result<()> {
    let traces: Value = serde_json::from_str(TRACE).map_err(|_| SessionError::Invalid)?;
    let mut host = host(&traces)?;
    let owner = Owner::from(&host.scope);
    host.journal.claim(&owner).await?;
    let catalog = host
        .discover(decode(traces["catalog"]["query"].clone())?)
        .await?;
    assert_eq!(catalog.entries[0].profile_id, host.scope.profile_id);
    let mut after = 0;
    let mut messages = String::new();
    let mut finished = Vec::new();
    for step in decode::<Vec<Value>>(traces["rich"]["steps"].clone())? {
        let command =
            decode(json!({"protocolVersion":1,"scope":host.scope,"command":step["command"]}))?;
        host.submit(command).await?;
        host.request = None;
        for entry in decode::<Vec<Value>>(step["events"].clone())? {
            let event = decode(entry["event"].clone())?;
            host.driver
                .updates
                .lock()
                .map_err(|_| SessionError::Unavailable)?
                .push_back((host.scope.clone(), event));
            let frame = host.next(&host.scope, after).await?;
            assert_eq!(frame.sequence.0.get(), entry["sequence"]);
            after = frame.sequence.0.get();
            if let SessionEvent::Turn { turn, update } = frame.event {
                match update {
                    TurnUpdate::PermissionRequested { .. } | TurnUpdate::InputRequested { .. } => {
                        host.request = Some((turn, update))
                    }
                    TurnUpdate::Text { delta } => messages.push_str(&delta),
                    TurnUpdate::Completed {
                        reason: StopReason::EndTurn,
                    } => finished.push(turn.turn_id.0.as_str().to_owned()),
                    TurnUpdate::Delivery { .. }
                    | TurnUpdate::Tool { .. }
                    | TurnUpdate::Diff { .. }
                    | TurnUpdate::Plan { .. }
                    | TurnUpdate::Context { .. }
                    | TurnUpdate::ChildWork { .. }
                    | TurnUpdate::PermissionResolved { .. }
                    | TurnUpdate::InputResolved { .. }
                    | TurnUpdate::Completed {
                        reason:
                            StopReason::MaxTokens
                            | StopReason::MaxTurnRequests
                            | StopReason::Refusal
                            | StopReason::Cancelled
                            | StopReason::Error,
                    }
                    | TurnUpdate::Failed { .. } => {}
                }
            }
        }
    }
    assert_eq!(finished, ["t1", "t2"]);
    assert_eq!(messages, "Unchanged.Edit denied.");
    let records = host
        .journal
        .read(&owner.conversation, JournalOffset(0), 50)
        .await?;
    assert_eq!(records.len(), 20);
    assert!(matches!(&records[0], JournalRecord::Intent(cmd)
        if matches!(cmd.command, SessionCommand::Start { .. })));
    let last = host
        .journal
        .read(&owner.conversation, JournalOffset(19), 1)
        .await?;
    assert!(
        matches!(last.as_slice(), [JournalRecord::Event(event)] if event.sequence.0.get() == 15)
    );
    host.journal.release(&owner).await?;
    let calls = host
        .driver
        .calls
        .lock()
        .map_err(|_| SessionError::Unavailable)?;
    assert_eq!(calls.len(), 5);
    assert!(matches!(
        calls[2].command,
        SessionCommand::Permission {
            decision: PermissionDecision::Deny,
            ..
        }
    ));
    assert!(matches!(&calls[4].command, SessionCommand::Input { answer, .. } if answer == "Short"));
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
async fn foreign_and_stale_mutations_never_reach_journal_or_driver() -> Result<()> {
    let traces: Value = serde_json::from_str(TRACE).map_err(|_| SessionError::Invalid)?;
    let mut host = host(&traces)?;
    let old = host.scope.clone();
    host.scope.attempt_id = decode(json!("a2"))?;
    let turn = json!({"turnId":"t1","submissionId":"s1"});
    host.request = Some((
        decode(turn.clone())?,
        decode(
            json!({"kind":"permissionRequested","requestId":"r1","toolCallId":"tool1","action":"edit","target":"note.txt"}),
        )?,
    ));
    let mut current = json!({"protocolVersion":1,"scope":host.scope,"command":{"kind":"permission","requestId":"r1","turn":turn,"decision":"allowOnce"}});
    for (pointer, value) in [
        ("/scope/host", json!({"kind":"windows"})),
        ("/scope/host/distro", json!("Debian")),
        ("/scope/attemptId", json!("a1")),
        ("/scope/profileId", json!(8)),
        ("/scope/providerId", json!("other")),
        ("/command/requestId", json!("r2")),
        ("/command/turn/submissionId", json!("other")),
    ] {
        let mut raw = current.clone();
        if let Some(slot) = raw.pointer_mut(pointer) {
            *slot = value;
        }
        assert_eq!(host.submit(decode(raw)?).await, Err(SessionError::Stale));
    }
    let late = decode(
        json!({"kind":"turn","turn":turn,"update":{"kind":"completed","reason":"endTurn"}}),
    )?;
    host.driver
        .updates
        .lock()
        .map_err(|_| SessionError::Unavailable)?
        .push_back((old, late));
    assert!(matches!(
        host.next(&host.scope, 6).await,
        Err(SessionError::Stale)
    ));
    host.effective = Capabilities::default();
    assert_eq!(
        host.submit(decode(current.clone())?).await,
        Err(SessionError::Unsupported)
    );
    current["protocolVersion"] = json!(99);
    assert!(matches!(
        decode::<CommandFrame>(current),
        Err(SessionError::Invalid)
    ));
    assert!(
        host.driver
            .calls
            .lock()
            .map_err(|_| SessionError::Unavailable)?
            .is_empty()
    );
    assert!(
        host.journal
            .0
            .lock()
            .map_err(|_| SessionError::Unavailable)?
            .is_empty()
    );
    Ok(())
}

#[test]
fn optional_mutations_need_effective_capabilities() -> Result<()> {
    let traces: Value = serde_json::from_str(TRACE).map_err(|_| SessionError::Invalid)?;
    let host = host(&traces)?;
    let turn = decode(json!({"turnId":"t2","submissionId":"s2"}))?;
    let mut admission = Admission {
        scope: &host.scope,
        active: Some(&turn),
        pending: None,
        effective: Capabilities::default(),
    };
    let mut cases = decode::<Vec<Value>>(traces["additionalCommands"].clone())?;
    cases.push(traces["rich"]["steps"][0]["command"].clone());
    cases.push(traces["rich"]["steps"][1]["command"].clone());
    for raw in cases {
        let frame: CommandFrame =
            decode(json!({"protocolVersion":1,"scope":host.scope,"command":raw}))?;
        admission.effective = Capabilities::default();
        match frame.command {
            SessionCommand::Stop { .. } | SessionCommand::SaveDraft { .. } => {
                assert!(admission.admit(frame.clone()).is_ok())
            }
            SessionCommand::Start { .. }
            | SessionCommand::Resume { .. }
            | SessionCommand::SelectModel { .. }
            | SessionCommand::Submit { .. }
            | SessionCommand::Permission { .. }
            | SessionCommand::Input { .. } => assert!(matches!(
                admission.admit(frame.clone()),
                Err(SessionError::Unsupported)
            )),
        }
        admission.effective = host.effective;
        assert!(admission.admit(frame).is_ok());
    }
    Ok(())
}
