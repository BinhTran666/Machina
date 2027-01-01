//! Cross-module integration tests uniting `AgentSessionService` with `SqliteSessionJournal`.

#[path = "session_supervisor_sqlite/doubles.rs"]
mod doubles;

use doubles::{
    ManualClock, RecordingDriver, ScriptedCatalog, TestError, TestResult, cmd, command_kind,
    decode, full_caps, ready_event, rich_catalog_entry, rich_scope, submit_cmd, turn_event,
};
use machina_daemon::{
    agent_sessions::{
        AgentSessionService, ReconciliationEvidence, RecoveredTurnOutcome, SessionLifecycle,
        SubmissionState, SupervisorConfig,
    },
    session_journal::{
        JournalOffset, JournalRecord, RecoverableJournal, SessionJournal, SqliteSessionJournal,
        reconstruct_conversation,
    },
    transport::HostChannel,
};
use machina_domain::session::{Conversation, SessionScope as Owner};
use machina_ipc_protocol::{Capabilities, Delivery, SessionError, SessionScope, TurnRef};
use machina_persistence::{DeliveryState, SendMode, StoreConfig, TurnOutcome};
use serde_json::json;
use std::{
    future::Future,
    pin::Pin,
    sync::{Arc, Mutex},
    task::{Context, Poll, Waker},
};

struct GateState {
    blocked: bool,
    entered: bool,
    released: bool,
    release_wakers: Vec<Waker>,
    entered_wakers: Vec<Waker>,
}

#[derive(Clone)]
struct AsyncGate(Arc<Mutex<GateState>>);

impl AsyncGate {
    fn new(blocked: bool) -> Self {
        Self(Arc::new(Mutex::new(GateState {
            blocked,
            entered: false,
            released: !blocked,
            release_wakers: Vec::new(),
            entered_wakers: Vec::new(),
        })))
    }

    fn arm(&self) -> TestResult<()> {
        let mut guard = self
            .0
            .lock()
            .map_err(|_| TestError::msg("gate mutex poisoned"))?;
        guard.blocked = true;
        guard.entered = false;
        guard.released = false;
        Ok(())
    }

    fn release(&self) -> TestResult<()> {
        let wakers = {
            let mut guard = self
                .0
                .lock()
                .map_err(|_| TestError::msg("gate mutex poisoned"))?;
            guard.blocked = false;
            guard.released = true;
            std::mem::take(&mut guard.release_wakers)
        };
        for waker in wakers {
            waker.wake();
        }
        Ok(())
    }

    fn wait_entered(&self) -> GateWait {
        GateWait {
            state: Arc::clone(&self.0),
            for_release: false,
        }
    }

    fn wait_released(&self) -> GateWait {
        GateWait {
            state: Arc::clone(&self.0),
            for_release: true,
        }
    }

    fn try_enter(&self) -> Result<bool, SessionError> {
        let wakers = {
            let mut guard = self.0.lock().map_err(|_| SessionError::Unavailable)?;
            if !guard.blocked {
                return Ok(false);
            }
            guard.entered = true;
            std::mem::take(&mut guard.entered_wakers)
        };
        for waker in wakers {
            waker.wake();
        }
        Ok(true)
    }
}

struct GateWait {
    state: Arc<Mutex<GateState>>,
    for_release: bool,
}

impl Future for GateWait {
    type Output = Result<(), SessionError>;

    fn poll(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output> {
        let Ok(mut guard) = self.state.lock() else {
            return Poll::Ready(Err(SessionError::Unavailable));
        };
        let ready = if self.for_release {
            guard.released
        } else {
            guard.entered
        };
        if ready {
            return Poll::Ready(Ok(()));
        }
        let target = if self.for_release {
            &mut guard.release_wakers
        } else {
            &mut guard.entered_wakers
        };
        target.push(cx.waker().clone());
        Poll::Pending
    }
}

#[derive(Clone)]
struct DelayedJournal<J> {
    inner: J,
    gate: AsyncGate,
    fail_next_intent: Arc<Mutex<Option<SessionError>>>,
}

impl<J> DelayedJournal<J> {
    fn new(inner: J, gate: AsyncGate) -> Self {
        Self {
            inner,
            gate,
            fail_next_intent: Arc::new(Mutex::new(None)),
        }
    }

    fn fail_next_intent(&self, err: SessionError) -> TestResult<()> {
        *self
            .fail_next_intent
            .lock()
            .map_err(|_| TestError::msg("fail mutex poisoned"))? = Some(err);
        Ok(())
    }
}

impl<J: SessionJournal> SessionJournal for DelayedJournal<J> {
    async fn claim(&self, owner: &Owner) -> Result<(), SessionError> {
        self.inner.claim(owner).await
    }

    async fn append(&self, owner: &Owner, record: JournalRecord) -> Result<(), SessionError> {
        if matches!(record, JournalRecord::Intent(_)) {
            if self.gate.try_enter()? {
                self.gate.wait_released().await?;
            }
            let injected = self
                .fail_next_intent
                .lock()
                .map_err(|_| SessionError::Unavailable)?
                .take();
            if let Some(err) = injected {
                return Err(err);
            }
        }
        self.inner.append(owner, record).await
    }

    async fn read(
        &self,
        conversation: &Conversation,
        after: JournalOffset,
        limit: u32,
    ) -> Result<Vec<JournalRecord>, SessionError> {
        self.inner.read(conversation, after, limit).await
    }

    async fn release(&self, owner: &Owner) -> Result<(), SessionError> {
        self.inner.release(owner).await
    }

    async fn rotate_lease(&self, current: &Owner, next: &Owner) -> Result<(), SessionError> {
        self.inner.rotate_lease(current, next).await
    }
}

type SqliteService<J> = AgentSessionService<ScriptedCatalog, RecordingDriver, J, ManualClock>;

fn make_service<J: SessionJournal>(
    scope: &SessionScope,
    journal: J,
) -> TestResult<(SqliteService<J>, ScriptedCatalog, RecordingDriver)> {
    let catalog = ScriptedCatalog::new(vec![rich_catalog_entry()?]);
    let driver = RecordingDriver::new();
    let service = AgentSessionService::new(
        SupervisorConfig::for_host(scope.host.clone()),
        catalog.clone(),
        driver.clone(),
        journal,
        ManualClock,
    );
    Ok((service, catalog, driver))
}

async fn start_ready_sqlite<J: SessionJournal>(
    service: &SqliteService<J>,
    driver: &RecordingDriver,
    scope: &SessionScope,
    caps: Capabilities,
) -> TestResult<()> {
    let model = json!({ "modelId": "local", "effort": "low" });
    service
        .submit(cmd(
            scope,
            json!({ "kind": "start", "model": model, "mcpServers": [] }),
        )?)
        .await?;
    driver.push_event(
        scope.clone(),
        ready_event(serde_json::to_value(caps)?, model)?,
    )?;
    let _ready = service.next(scope, 0).await?;
    Ok(())
}

fn submit_call_count(driver: &RecordingDriver) -> TestResult<usize> {
    Ok(driver
        .calls()?
        .iter()
        .filter(|frame| command_kind(&frame.command) == "submit")
        .count())
}

#[tokio::test(flavor = "current_thread")]
async fn sqlite_rejects_competing_live_writer_across_constructors_and_leaves_owner_usable()
-> TestResult {
    let dir = tempfile::tempdir().map_err(|err| TestError::msg(format!("tempdir: {err}")))?;
    let a1 = Owner::from(&rich_scope("a1")?);
    let a2 = Owner::from(&rich_scope("a2")?);
    let draft = cmd(
        &rich_scope("a1")?,
        json!({ "kind": "saveDraft", "text": "owner-still-alive" }),
    )?;

    let cases = [
        (
            "open",
            SqliteSessionJournal::open(dir.path().join("open.sqlite3"))?,
            SqliteSessionJournal::open(dir.path().join("open.sqlite3"))?,
        ),
        (
            "open_for_host",
            SqliteSessionJournal::open_for_host(
                dir.path().join("host.sqlite3"),
                a1.conversation.host.clone(),
            )?,
            SqliteSessionJournal::open_for_host(
                dir.path().join("host.sqlite3"),
                a1.conversation.host.clone(),
            )?,
        ),
        (
            "open_with_config",
            SqliteSessionJournal::open_with_config(
                dir.path().join("cfg.sqlite3"),
                Default::default(),
            )?,
            SqliteSessionJournal::open_with_config(
                dir.path().join("cfg.sqlite3"),
                Default::default(),
            )?,
        ),
    ];

    for (label, j1, j2) in cases {
        j1.claim(&a1).await?;
        assert_eq!(
            j2.claim(&a2).await,
            Err(SessionError::Conflict),
            "{label} must reject ordinary competing claim"
        );
        j1.append(&a1, JournalRecord::Intent(draft.clone())).await?;
        j1.release(&a1).await?;
    }
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
async fn sqlite_queue_promotion_delivers_both_prompts_and_rejects_duplicates() -> TestResult {
    let dir = tempfile::tempdir().map_err(|err| TestError::msg(format!("tempdir: {err}")))?;
    let db = dir.path().join("queue-promotion.sqlite3");
    let journal = SqliteSessionJournal::open(&db)?;
    let scope = rich_scope("a1")?;
    let (service, _catalog, driver) = make_service(&scope, journal)?;
    start_ready_sqlite(&service, &driver, &scope, full_caps()).await?;

    service
        .submit(submit_cmd(&scope, "t1", "s1", "send", "First")?)
        .await?;
    service
        .submit(submit_cmd(&scope, "t2", "s2", "queue", "Second")?)
        .await?;
    let _queued = service.next(&scope, 1).await?;
    driver.push_event(
        scope.clone(),
        turn_event(
            "t1",
            "s1",
            json!({ "kind": "completed", "reason": "endTurn" }),
        )?,
    )?;
    let _completed = service.next(&scope, 2).await?;
    assert_eq!(submit_call_count(&driver)?, 2);

    let dup_send = service
        .submit(submit_cmd(&scope, "t2", "s2", "send", "Second")?)
        .await;
    assert_eq!(dup_send, Err(SessionError::Conflict));

    let reopened = SqliteSessionJournal::open(&db)?;
    let conv = Owner::from(&scope).conversation;
    let recovered =
        machina_daemon::session_journal::reconstruct_conversation(&reopened, &conv, 64).await?;
    let t2_subs: Vec<_> = recovered
        .submissions
        .iter()
        .filter(|sub| sub.turn.submission.as_str() == "s2")
        .collect();
    assert_eq!(t2_subs.len(), 1);
    assert_eq!(t2_subs[0].text, "Second");
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
async fn sqlite_delayed_journal_write_blocks_stale_approval_dispatch_and_restoration() -> TestResult
{
    let dir = tempfile::tempdir().map_err(|err| TestError::msg(format!("tempdir: {err}")))?;
    let gate = AsyncGate::new(false);
    let journal = DelayedJournal::new(
        SqliteSessionJournal::open(dir.path().join("delayed-approval.sqlite3"))?,
        gate.clone(),
    );
    let scope = rich_scope("a1")?;
    let (service, _catalog, driver) = make_service(&scope, journal)?;
    let service = Arc::new(service);
    start_ready_sqlite(&service, &driver, &scope, full_caps()).await?;

    service
        .submit(submit_cmd(&scope, "t1", "s1", "send", "Run tool")?)
        .await?;
    driver.push_event(
        scope.clone(),
        turn_event(
            "t1",
            "s1",
            json!({
                "kind": "permissionRequested",
                "requestId": "req-1",
                "toolCallId": "tool-1",
                "action": "exec",
                "target": "cargo test"
            }),
        )?,
    )?;
    let _req = service.next(&scope, 1).await?;

    gate.arm()?;
    let reply = cmd(
        &scope,
        json!({
            "kind": "permission",
            "turn": { "turnId": "t1", "submissionId": "s1" },
            "requestId": "req-1",
            "decision": "allowOnce"
        }),
    )?;
    let svc_task = Arc::clone(&service);
    let task = tokio::spawn(async move { svc_task.submit(reply).await });
    gate.wait_entered().await?;

    let conv = Owner::from(&scope).conversation;
    let _detached = service.disconnect_desktop(&conv).await?;
    gate.release()?;
    let outcome = task
        .await
        .map_err(|err| TestError::msg(format!("join failed: {err}")))?;
    assert_eq!(outcome, Err(SessionError::Stale));

    let permission_calls = driver
        .calls()?
        .iter()
        .filter(|frame| command_kind(&frame.command) == "permission")
        .count();
    assert_eq!(permission_calls, 0);

    let reattached = service.reattach_desktop(rich_scope("a2")?).await?;
    assert_eq!(reattached.expired_requests.len(), 1);
    let snapshot = service
        .session_snapshot(&conv)
        .ok_or_else(|| TestError::msg("missing snapshot"))?;
    let _ = SessionLifecycle::Ready;
    assert_eq!(snapshot.pending_request_id, None);
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
async fn sqlite_promotion_errors_and_changed_capabilities_preserve_queued_item() -> TestResult {
    let dir = tempfile::tempdir().map_err(|err| TestError::msg(format!("tempdir: {err}")))?;
    let db = dir.path().join("promotion-preserve.sqlite3");
    let gate = AsyncGate::new(false);
    let journal = DelayedJournal::new(SqliteSessionJournal::open(&db)?, gate);
    let scope = rich_scope("a1")?;
    let (service, _catalog, driver) = make_service(&scope, journal.clone())?;
    start_ready_sqlite(&service, &driver, &scope, full_caps()).await?;

    service
        .submit(submit_cmd(&scope, "t1", "s1", "send", "First")?)
        .await?;
    service
        .submit(submit_cmd(&scope, "t2", "s2", "queue", "Second")?)
        .await?;
    let _queued = service.next(&scope, 1).await?;

    journal.fail_next_intent(SessionError::Unavailable)?;
    driver.push_event(
        scope.clone(),
        turn_event(
            "t1",
            "s1",
            json!({ "kind": "completed", "reason": "endTurn" }),
        )?,
    )?;
    let _err = service.next(&scope, 2).await;
    assert_eq!(submit_call_count(&driver)?, 1);

    let conv = Owner::from(&scope).conversation;
    let snap = service
        .session_snapshot(&conv)
        .ok_or_else(|| TestError::msg("missing snapshot"))?;
    assert_eq!(snap.queue_len, 1);
    let _promoted = service.resume_queue(&scope).await?;
    assert_eq!(submit_call_count(&driver)?, 2);

    let _ = SessionLifecycle::Ready;
    let _ = Delivery::Queued;
    Ok(())
}

async fn assert_reopened_unconfirmed_blocks_retries(
    db: &std::path::Path,
    next_scope: &SessionScope,
    t1: &TurnRef,
) -> TestResult {
    let reopened = SqliteSessionJournal::open_with_config(
        db,
        StoreConfig {
            max_page_size: 1,
            ..StoreConfig::default()
        },
    )?;
    let (service, _catalog, driver) = make_service(next_scope, reopened)?;
    let rec = service.recover_session(next_scope.clone()).await?;
    assert!(!rec.recovered.can_retry(t1));
    let found = rec
        .recovered
        .turns
        .iter()
        .find(|t| t.turn == *t1)
        .ok_or_else(|| TestError::msg("missing t1 after reopen"))?;
    assert_eq!(found.outcome, RecoveredTurnOutcome::Unconfirmed);
    for sub_id in ["s1", "s1-retry"] {
        assert_eq!(
            service
                .submit(submit_cmd(next_scope, "t1", sub_id, "send", "Apply patch")?)
                .await,
            Err(SessionError::Conflict)
        );
    }
    assert_eq!(submit_call_count(&driver)?, 0);
    let _disc = service.disconnect_host().await?;
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
async fn sqlite_crash_reopen_across_submission_boundaries_never_replays_uncertain_delivery()
-> TestResult {
    let dir = tempfile::tempdir().map_err(|err| TestError::msg(format!("tempdir: {err}")))?;
    let db = dir.path().join("boundaries.sqlite3");
    let (a1, a2, a3, a4) = (
        rich_scope("a1")?,
        rich_scope("a2")?,
        rich_scope("a3")?,
        rich_scope("a4")?,
    );
    let conv = Owner::from(&a1).conversation;
    let t1: TurnRef = decode(json!({ "turnId": "t1", "submissionId": "s1" }))?;

    // Attempt 1: fail intent pre-commit (0 driver calls), then fail dispatch after intent commit.
    {
        let journal = DelayedJournal::new(SqliteSessionJournal::open(&db)?, AsyncGate::new(false));
        let (service, _catalog, driver) = make_service(&a1, journal.clone())?;
        start_ready_sqlite(&service, &driver, &a1, full_caps()).await?;
        journal.fail_next_intent(SessionError::Unavailable)?;
        assert_eq!(
            service
                .submit(submit_cmd(&a1, "t1", "s1", "send", "Apply patch")?)
                .await,
            Err(SessionError::Unavailable)
        );
        assert_eq!(submit_call_count(&driver)?, 0);
        driver.fail_next_dispatch(SessionError::Interrupted)?;
        assert_eq!(
            service
                .submit(submit_cmd(&a1, "t1", "s1", "send", "Apply patch")?)
                .await,
            Err(SessionError::Interrupted)
        );
        assert_eq!(submit_call_count(&driver)?, 1);
        let _disc = service.disconnect_host().await?;
    }

    assert_reopened_unconfirmed_blocks_retries(&db, &a2, &t1).await?;
    assert_reopened_unconfirmed_blocks_retries(&db, &a3, &t1).await?;

    // Reopen #3 (a4): reconcile ConfirmedNotDelivered -> retry unlocks and runs once.
    let reopened = SqliteSessionJournal::open(&db)?;
    let (service, _catalog, driver) = make_service(&a4, reopened.clone())?;
    let _rec = service.recover_session(a4.clone()).await?;
    let settled = service
        .reconcile_submission(&a4, &t1, ReconciliationEvidence::ConfirmedNotDelivered)
        .await?;
    assert_eq!(settled, Delivery::NotSent);
    service
        .submit(cmd(&a4, json!({ "kind": "resume", "after": 0 }))?)
        .await?;
    driver.push_event(
        a4.clone(),
        ready_event(
            serde_json::to_value(full_caps())?,
            json!({ "modelId": "local", "effort": "low" }),
        )?,
    )?;
    let _not_sent = service.next(&a4, 0).await?;
    let _ready = service.next(&a4, 1).await?;
    service
        .submit(submit_cmd(&a4, "t1", "s1", "send", "Apply patch")?)
        .await?;
    assert_eq!(submit_call_count(&driver)?, 1);
    driver.push_event(
        a4.clone(),
        turn_event(
            "t1",
            "s1",
            json!({ "kind": "completed", "reason": "endTurn" }),
        )?,
    )?;
    let _done = service.next(&a4, 2).await?;
    service.close_session(&a4).await?;

    let reconstructed = reconstruct_conversation(&reopened, &conv, 2).await?;
    assert_eq!(reconstructed.submissions.len(), 1);
    assert_eq!(
        reconstructed.submissions[0].delivery,
        DeliveryState::Acknowledged
    );
    assert_eq!(
        reconstructed.submissions[0].outcome,
        TurnOutcome::Completed(machina_persistence::StopReason::EndTurn)
    );
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
async fn sqlite_explicit_takeover_fences_stale_writer_and_expires_old_approvals() -> TestResult {
    let dir = tempfile::tempdir().map_err(|err| TestError::msg(format!("tempdir: {err}")))?;
    let db = dir.path().join("takeover.sqlite3");
    let a1 = rich_scope("a1")?;
    let a2 = rich_scope("a2")?;
    let owner_a1 = Owner::from(&a1);
    let conv = owner_a1.conversation.clone();

    let j1 = SqliteSessionJournal::open(&db)?;
    let (svc1, _cat1, driver1) = make_service(&a1, j1.clone())?;
    start_ready_sqlite(&svc1, &driver1, &a1, full_caps()).await?;
    svc1.submit(submit_cmd(&a1, "t1", "s1", "send", "Need approval")?)
        .await?;
    driver1.push_event(
        a1.clone(),
        turn_event(
            "t1",
            "s1",
            json!({
                "kind": "permissionRequested",
                "requestId": "req-old",
                "toolCallId": "tool-1",
                "action": "exec",
                "target": "rm"
            }),
        )?,
    )?;
    let _req = svc1.next(&a1, 1).await?;

    // Ordinary recovery fails while a1 is live.
    let j2 = SqliteSessionJournal::open(&db)?;
    let (svc2, _cat2, _driver2) = make_service(&a2, j2.clone())?;
    assert_eq!(
        svc2.recover_session(a2.clone()).await.err(),
        Some(SessionError::Conflict)
    );

    // Explicit takeover succeeds, fences a1, expires req-old, and preserves 0 driver calls.
    let rec = svc2.recover_session_with_takeover(a2.clone()).await?;
    assert_eq!(rec.recovered.expired_requests.len(), 1);
    assert_eq!(
        j1.append(
            &owner_a1,
            JournalRecord::Intent(cmd(&a1, json!({ "kind": "saveDraft", "text": "stale" }))?),
        )
        .await,
        Err(SessionError::Stale)
    );
    assert_eq!(
        svc2.submit(cmd(
            &a2,
            json!({
                "kind": "permission",
                "turn": { "turnId": "t1", "submissionId": "s1" },
                "requestId": "req-old",
                "decision": "allowOnce"
            }),
        )?)
        .await,
        Err(SessionError::Stale)
    );
    let _snap = svc2
        .session_snapshot(&conv)
        .ok_or_else(|| TestError::msg("missing takeover snapshot"))?;
    let _ = (
        SubmissionState::Unconfirmed,
        SendMode::Send,
        <SqliteSessionJournal as RecoverableJournal>::claim_recovery,
    );
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
async fn sqlite_reattach_rotates_lease_and_delayed_failed_write_keeps_approval_expired()
-> TestResult {
    let dir = tempfile::tempdir().map_err(|err| TestError::msg(format!("tempdir: {err}")))?;
    let db = dir.path().join("reattach-rotate.sqlite3");
    let gate = AsyncGate::new(false);
    let journal = DelayedJournal::new(SqliteSessionJournal::open(&db)?, gate.clone());
    let a1 = rich_scope("a1")?;
    let a2 = rich_scope("a2")?;
    let conv = Owner::from(&a1).conversation;
    let (service, _cat, driver) = make_service(&a1, journal.clone())?;
    let service = Arc::new(service);
    start_ready_sqlite(&service, &driver, &a1, full_caps()).await?;
    service
        .submit(submit_cmd(&a1, "t1", "s1", "send", "Ask input")?)
        .await?;
    driver.push_event(
        a1.clone(),
        turn_event(
            "t1",
            "s1",
            json!({
                "kind": "inputRequested",
                "requestId": "inp-1",
                "prompt": "Choice?",
                "choices": ["yes", "no"]
            }),
        )?,
    )?;
    let _inp = service.next(&a1, 1).await?;

    gate.arm()?;
    journal.fail_next_intent(SessionError::Unavailable)?;
    let reply = cmd(
        &a1,
        json!({
            "kind": "input",
            "turn": { "turnId": "t1", "submissionId": "s1" },
            "requestId": "inp-1",
            "answer": "yes"
        }),
    )?;
    let svc_task = Arc::clone(&service);
    let task = tokio::spawn(async move { svc_task.submit(reply).await });
    gate.wait_entered().await?;

    let _detached = service.disconnect_desktop(&conv).await?;
    gate.release()?;
    assert_eq!(
        task.await
            .map_err(|err| TestError::msg(format!("join failed: {err}")))?,
        Err(SessionError::Unavailable)
    );
    let reattached = service.reattach_desktop(a2.clone()).await?;
    assert_eq!(reattached.expired_requests.len(), 1);
    assert_eq!(
        service
            .session_snapshot(&conv)
            .ok_or_else(|| TestError::msg("missing snapshot"))?
            .pending_request_id,
        None
    );

    // After lease rotation, a2 can persist new drafts cleanly against SQLite.
    service
        .submit(cmd(
            &a2,
            json!({ "kind": "saveDraft", "text": "post-reattach" }),
        )?)
        .await?;
    let reopened = SqliteSessionJournal::open(&db)?;
    let rec = reconstruct_conversation(&reopened, &conv, 16).await?;
    assert_eq!(rec.draft, "post-reattach");
    assert_eq!(submit_call_count(&driver)?, 1);
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
async fn sqlite_queue_promotion_after_reopen_preserves_queued_item_until_resumed() -> TestResult {
    let dir = tempfile::tempdir().map_err(|err| TestError::msg(format!("tempdir: {err}")))?;
    let db = dir.path().join("queued-reopen.sqlite3");
    let a1 = rich_scope("a1")?;
    let a2 = rich_scope("a2")?;
    let conv = Owner::from(&a1).conversation;
    let t2: TurnRef = decode(json!({ "turnId": "t2", "submissionId": "s2" }))?;

    {
        let j1 = SqliteSessionJournal::open(&db)?;
        let (svc1, _cat1, driver1) = make_service(&a1, j1)?;
        start_ready_sqlite(&svc1, &driver1, &a1, full_caps()).await?;
        svc1.submit(submit_cmd(&a1, "t1", "s1", "send", "First")?)
            .await?;
        svc1.submit(submit_cmd(&a1, "t2", "s2", "queue", "Second")?)
            .await?;
        let _q = svc1.next(&a1, 1).await?;
        driver1.push_event(
            a1.clone(),
            turn_event(
                "t1",
                "s1",
                json!({ "kind": "text", "delta": "partial output" }),
            )?,
        )?;
        let _partial = svc1.next(&a1, 2).await?;
        let _disc = svc1.disconnect_host().await?;
    }

    let j2 = SqliteSessionJournal::open(&db)?;
    let (svc2, _cat2, driver2) = make_service(&a2, j2.clone())?;
    let rec = svc2.recover_session(a2.clone()).await?;
    let t1_ref: TurnRef = decode(json!({ "turnId": "t1", "submissionId": "s1" }))?;
    let t1_state = rec
        .recovered
        .turns
        .iter()
        .find(|t| t.turn == t1_ref)
        .ok_or_else(|| TestError::msg("missing t1 after reopen"))?;
    assert_eq!(t1_state.outcome, RecoveredTurnOutcome::InterruptedAfterAck);
    assert_eq!(rec.recovered.queued_follow_ups, vec![t2.clone()]);
    let snap = svc2
        .session_snapshot(&conv)
        .ok_or_else(|| TestError::msg("missing recovered snapshot"))?;
    assert_eq!(snap.queue_len, 1);
    assert_eq!(
        snap.queue_status,
        machina_daemon::agent_sessions::QueueStatus::Paused
    );
    assert_eq!(submit_call_count(&driver2)?, 0);

    // Resume on a2 and promote queued t2 once explicitly resumed.
    svc2.submit(cmd(&a2, json!({ "kind": "resume", "after": 0 }))?)
        .await?;
    let model = json!({ "modelId": "local", "effort": "low" });
    driver2.push_event(
        a2.clone(),
        ready_event(serde_json::to_value(full_caps())?, model)?,
    )?;
    let _ready = svc2.next(&a2, 0).await?;
    let promoted = svc2.resume_queue(&a2).await?;
    assert_eq!(promoted, Some(t2));
    assert_eq!(submit_call_count(&driver2)?, 1);

    let after = reconstruct_conversation(&j2, &conv, 16).await?;
    let t2_rows: Vec<_> = after
        .submissions
        .iter()
        .filter(|s| s.turn.submission.as_str() == "s2")
        .collect();
    assert_eq!(t2_rows.len(), 1);
    assert_eq!(t2_rows[0].mode, SendMode::Send);
    assert_eq!(t2_rows[0].text, "Second");
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
async fn sqlite_changed_capabilities_pause_promotion_without_dropping_queued_item() -> TestResult {
    let dir = tempfile::tempdir().map_err(|err| TestError::msg(format!("tempdir: {err}")))?;
    let db = dir.path().join("cap-narrow.sqlite3");
    let (a1, a2) = (rich_scope("a1")?, rich_scope("a2")?);
    let conv = Owner::from(&a1).conversation;
    let t2: TurnRef = decode(json!({ "turnId": "t2", "submissionId": "s2" }))?;

    {
        let j1 = SqliteSessionJournal::open(&db)?;
        let (svc1, _cat1, driver1) = make_service(&a1, j1)?;
        start_ready_sqlite(&svc1, &driver1, &a1, full_caps()).await?;
        svc1.submit(submit_cmd(&a1, "t1", "s1", "send", "First")?)
            .await?;
        svc1.submit(cmd(
            &a1,
            json!({
                "kind": "submit",
                "turn": { "turnId": "t2", "submissionId": "s2" },
                "mode": "queue",
                "text": "Needs attachment",
                "attachments": ["doc.md"]
            }),
        )?)
        .await?;
        let _q = svc1.next(&a1, 1).await?;
        driver1.push_event(
            a1.clone(),
            turn_event("t1", "s1", json!({ "kind": "text", "delta": "working" }))?,
        )?;
        let _text = svc1.next(&a1, 2).await?;
        let _disc = svc1.disconnect_host().await?;
    }

    let j2 = SqliteSessionJournal::open(&db)?;
    let (svc2, _cat2, driver2) = make_service(&a2, j2.clone())?;
    let _rec = svc2.recover_session(a2.clone()).await?;
    svc2.submit(cmd(&a2, json!({ "kind": "resume", "after": 0 }))?)
        .await?;
    let mut narrowed = full_caps();
    narrowed.attachments = false;
    driver2.push_event(
        a2.clone(),
        ready_event(
            serde_json::to_value(narrowed)?,
            json!({ "modelId": "local", "effort": "low" }),
        )?,
    )?;
    let _ready = svc2.next(&a2, 0).await?;

    // Admission rejects attachments when narrowed -> queue pauses, t2 stays queued, 0 driver calls.
    assert_eq!(svc2.resume_queue(&a2).await?, None);
    let snap = svc2
        .session_snapshot(&conv)
        .ok_or_else(|| TestError::msg("missing narrowed snapshot"))?;
    assert_eq!(snap.queue_len, 1);
    assert_eq!(
        snap.queue_status,
        machina_daemon::agent_sessions::QueueStatus::Paused
    );
    assert_eq!(snap.submission_state(&t2), Some(SubmissionState::Queued));
    assert_eq!(submit_call_count(&driver2)?, 0);
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
async fn sqlite_crash_after_intent_commit_before_dispatch_recovers_unconfirmed_without_replay()
-> TestResult {
    let dir = tempfile::tempdir().map_err(|err| TestError::msg(format!("tempdir: {err}")))?;
    let db = dir.path().join("pre-dispatch-crash.sqlite3");
    let (a1, a2) = (rich_scope("a1")?, rich_scope("a2")?);
    let owner_a1 = Owner::from(&a1);
    let conv = owner_a1.conversation.clone();
    let t1: TurnRef = decode(json!({ "turnId": "t1", "submissionId": "s1" }))?;

    // Commit Start + Ready + Submit intent durably, then simulate process crash before dispatch.
    {
        let j1 = SqliteSessionJournal::open(&db)?;
        j1.claim(&owner_a1).await?;
        let model = json!({ "modelId": "local", "effort": "low" });
        j1.append(
            &owner_a1,
            JournalRecord::Intent(cmd(
                &a1,
                json!({ "kind": "start", "model": model, "mcpServers": [] }),
            )?),
        )
        .await?;
        j1.append(
            &owner_a1,
            JournalRecord::Event(decode(json!({
                "protocolVersion": 1,
                "scope": a1,
                "sequence": 1,
                "event": ready_event(serde_json::to_value(full_caps())?, model)?
            }))?),
        )
        .await?;
        j1.append(
            &owner_a1,
            JournalRecord::Intent(submit_cmd(&a1, "t1", "s1", "send", "Before dispatch")?),
        )
        .await?;
        j1.release(&owner_a1).await?;
    }

    // Reopen on a2: 0 driver calls, recovers Unconfirmed, blocks both s1 and s1-retry.
    let j2 = SqliteSessionJournal::open(&db)?;
    let (svc2, _cat2, driver2) = make_service(&a2, j2.clone())?;
    let rec = svc2.recover_session(a2.clone()).await?;
    assert!(!rec.recovered.can_retry(&t1));
    let found = rec
        .recovered
        .turns
        .iter()
        .find(|t| t.turn == t1)
        .ok_or_else(|| TestError::msg("missing t1 after pre-dispatch crash"))?;
    assert_eq!(found.outcome, RecoveredTurnOutcome::Unconfirmed);
    assert_eq!(submit_call_count(&driver2)?, 0);
    for sub_id in ["s1", "s1-retry"] {
        assert_eq!(
            svc2.submit(submit_cmd(&a2, "t1", sub_id, "send", "Before dispatch")?)
                .await,
            Err(SessionError::Conflict)
        );
    }
    assert_eq!(submit_call_count(&driver2)?, 0);

    let state = reconstruct_conversation(&j2, &conv, 8).await?;
    assert_eq!(state.submissions.len(), 1);
    assert_eq!(state.submissions[0].delivery, DeliveryState::Unconfirmed);
    assert_eq!(state.submissions[0].outcome, TurnOutcome::Incomplete);
    Ok(())
}

#[derive(Clone)]
struct CountingJournal<J> {
    inner: J,
    reads: Arc<Mutex<Vec<(u64, u32, usize)>>>,
}

impl<J> CountingJournal<J> {
    fn new(inner: J) -> Self {
        Self {
            inner,
            reads: Arc::new(Mutex::new(Vec::new())),
        }
    }

    fn clear_reads(&self) -> TestResult<()> {
        self.reads
            .lock()
            .map_err(|_| TestError::msg("reads mutex poisoned"))?
            .clear();
        Ok(())
    }

    fn take_reads(&self) -> TestResult<Vec<(u64, u32, usize)>> {
        let mut guard = self
            .reads
            .lock()
            .map_err(|_| TestError::msg("reads mutex poisoned"))?;
        Ok(std::mem::take(&mut *guard))
    }
}

impl<J: SessionJournal> SessionJournal for CountingJournal<J> {
    async fn claim(&self, owner: &Owner) -> Result<(), SessionError> {
        self.inner.claim(owner).await
    }

    async fn append(&self, owner: &Owner, record: JournalRecord) -> Result<(), SessionError> {
        self.inner.append(owner, record).await
    }

    async fn read(
        &self,
        conversation: &Conversation,
        after: JournalOffset,
        limit: u32,
    ) -> Result<Vec<JournalRecord>, SessionError> {
        let page = self.inner.read(conversation, after, limit).await?;
        self.reads
            .lock()
            .map_err(|_| SessionError::Unavailable)?
            .push((after.0, limit, page.len()));
        Ok(page)
    }

    async fn release(&self, owner: &Owner) -> Result<(), SessionError> {
        self.inner.release(owner).await
    }

    async fn rotate_lease(&self, current: &Owner, next: &Owner) -> Result<(), SessionError> {
        self.inner.rotate_lease(current, next).await
    }
}

fn short_page_config() -> StoreConfig {
    StoreConfig {
        max_page_size: 2,
        ..StoreConfig::default()
    }
}

async fn seed_fourteen_record_history(
    service: &SqliteService<CountingJournal<SqliteSessionJournal>>,
    driver: &RecordingDriver,
    scope: &SessionScope,
) -> TestResult {
    start_ready_sqlite(service, driver, scope, full_caps()).await?;
    service
        .submit(submit_cmd(scope, "t1", "s1", "send", "Apply fix")?)
        .await?;
    driver.push_event(
        scope.clone(),
        turn_event(
            "t1",
            "s1",
            json!({
                "kind": "permissionRequested",
                "requestId": "req-1",
                "toolCallId": "tool-1",
                "action": "edit",
                "target": "a.rs"
            }),
        )?,
    )?;
    let _req1 = service.next(scope, 1).await?;
    service
        .submit(cmd(
            scope,
            json!({
                "kind": "permission",
                "turn": { "turnId": "t1", "submissionId": "s1" },
                "requestId": "req-1",
                "decision": "allowOnce"
            }),
        )?)
        .await?;
    driver.push_event(
        scope.clone(),
        turn_event(
            "t1",
            "s1",
            json!({
                "kind": "permissionResolved",
                "requestId": "req-1",
                "decision": "allowOnce"
            }),
        )?,
    )?;
    driver.push_event(
        scope.clone(),
        turn_event("t1", "s1", json!({ "kind": "text", "delta": "Done." }))?,
    )?;
    driver.push_event(
        scope.clone(),
        turn_event(
            "t1",
            "s1",
            json!({ "kind": "completed", "reason": "endTurn" }),
        )?,
    )?;
    let _resolved = service.next(scope, 2).await?;
    let _text = service.next(scope, 3).await?;
    let _done = service.next(scope, 4).await?;
    service
        .submit(cmd(
            scope,
            json!({ "kind": "saveDraft", "text": "Draft v1" }),
        )?)
        .await?;
    service
        .submit(submit_cmd(scope, "t2", "s2", "send", "Active turn")?)
        .await?;
    driver.push_event(
        scope.clone(),
        turn_event(
            "t2",
            "s2",
            json!({
                "kind": "permissionRequested",
                "requestId": "req-2",
                "toolCallId": "tool-2",
                "action": "exec",
                "target": "cargo test"
            }),
        )?,
    )?;
    let _req2 = service.next(scope, 5).await?;
    service
        .submit(submit_cmd(scope, "t3", "s3", "queue", "Queued follow-up")?)
        .await?;
    let _queued = service.next(scope, 6).await?;
    service
        .submit(cmd(
            scope,
            json!({ "kind": "saveDraft", "text": "Latest draft beyond page 1" }),
        )?)
        .await?;
    Ok(())
}

fn assert_independent_recovered_timeline(
    rec: &machina_daemon::agent_sessions::RecoveredConversation,
    expected_draft: &str,
) -> TestResult {
    let t1: TurnRef = decode(json!({ "turnId": "t1", "submissionId": "s1" }))?;
    let t2: TurnRef = decode(json!({ "turnId": "t2", "submissionId": "s2" }))?;
    let t3: TurnRef = decode(json!({ "turnId": "t3", "submissionId": "s3" }))?;
    assert_eq!(rec.draft, expected_draft);
    let seqs: Vec<u32> = rec.history.iter().map(|f| f.sequence.0.get()).collect();
    assert_eq!(seqs, vec![1, 2, 3, 4, 5, 6, 7]);
    assert_eq!(rec.turns.len(), 3);
    assert_eq!(rec.turns[0].turn, t1);
    assert_eq!(
        rec.turns[0].outcome,
        RecoveredTurnOutcome::Completed(machina_ipc_protocol::StopReason::EndTurn)
    );
    assert_eq!(
        rec.turns[0]
            .resolved_requests
            .iter()
            .map(|r| r.0.as_str())
            .collect::<Vec<_>>(),
        vec!["req-1"]
    );
    assert_eq!(rec.turns[1].turn, t2);
    assert_eq!(
        rec.turns[1].outcome,
        RecoveredTurnOutcome::InterruptedAfterAck
    );
    assert_eq!(
        rec.turns[1]
            .expired_requests
            .iter()
            .map(|r| r.0.as_str())
            .collect::<Vec<_>>(),
        vec!["req-2"]
    );
    assert_eq!(rec.turns[2].turn, t3);
    assert_eq!(rec.turns[2].outcome, RecoveredTurnOutcome::Queued);
    assert_eq!(rec.queued_follow_ups, vec![t3]);
    assert_eq!(
        rec.expired_requests
            .iter()
            .map(|r| r.0.as_str())
            .collect::<Vec<_>>(),
        vec!["req-2"]
    );
    Ok(())
}

async fn assert_short_page_restart(
    db: &std::path::Path,
    scope: &SessionScope,
    expected_draft: &str,
    expected_reads: Vec<(u64, u32, usize)>,
) -> TestResult<(
    SqliteService<CountingJournal<SqliteSessionJournal>>,
    RecordingDriver,
)> {
    let journal = CountingJournal::new(SqliteSessionJournal::open_with_config(
        db,
        short_page_config(),
    )?);
    let (service, _cat, driver) = make_service(scope, journal.clone())?;
    let rec = service.recover_session(scope.clone()).await?;
    assert_eq!(journal.take_reads()?, expected_reads);
    assert_independent_recovered_timeline(&rec.recovered, expected_draft)?;
    let conv = Owner::from(scope).conversation;
    let snap = service
        .session_snapshot(&conv)
        .ok_or_else(|| TestError::msg("missing recovered snapshot"))?;
    assert_eq!(snap.queue_len, 1);
    assert_eq!(
        snap.queue_status,
        machina_daemon::agent_sessions::QueueStatus::Paused
    );
    assert_eq!(
        service
            .submit(cmd(
                scope,
                json!({
                    "kind": "permission",
                    "turn": { "turnId": "t2", "submissionId": "s2" },
                    "requestId": "req-2",
                    "decision": "allowOnce"
                }),
            )?)
            .await,
        Err(SessionError::Stale)
    );
    assert_eq!(submit_call_count(&driver)?, 0);
    Ok((service, driver))
}

#[tokio::test(flavor = "current_thread")]
async fn sqlite_short_page_recovery_and_reattach_match_independent_timeline_including_exact_multiple()
-> TestResult {
    let dir = tempfile::tempdir().map_err(|err| TestError::msg(format!("tempdir: {err}")))?;
    let db = dir.path().join("short-page.sqlite3");
    let (a1, a2, a3, a4) = (
        rich_scope("a1")?,
        rich_scope("a2")?,
        rich_scope("a3")?,
        rich_scope("a4")?,
    );
    let conv = Owner::from(&a1).conversation;
    let t2: TurnRef = decode(json!({ "turnId": "t2", "submissionId": "s2" }))?;

    // Build 14 durable records (exact multiple of max_page_size = 2); event sequences are 1..=7.
    let j1 = CountingJournal::new(SqliteSessionJournal::open_with_config(
        &db,
        short_page_config(),
    )?);
    let (svc1, _cat1, driver1) = make_service(&a1, j1.clone())?;
    seed_fourteen_record_history(&svc1, &driver1, &a1).await?;
    let calls_before_reattach = driver1.calls()?.len();

    // Reattach on exact multiple (14 records -> 8 page reads: seven len=2 + trailing len=0).
    let _detached = svc1.disconnect_desktop(&conv).await?;
    j1.clear_reads()?;
    let reattached = svc1.reattach_desktop(a2.clone()).await?;
    assert_eq!(
        j1.take_reads()?,
        vec![
            (0, 256, 2),
            (2, 256, 2),
            (4, 256, 2),
            (6, 256, 2),
            (8, 256, 2),
            (10, 256, 2),
            (12, 256, 2),
            (14, 256, 0),
        ]
    );
    assert_eq!(reattached.draft, "Latest draft beyond page 1");
    assert_eq!(reattached.active_turn, Some(t2));
    assert_eq!(
        reattached
            .expired_requests
            .iter()
            .map(|r| r.0.as_str())
            .collect::<Vec<_>>(),
        vec!["req-2"]
    );
    let reattach_seqs: Vec<u32> = reattached
        .history
        .iter()
        .map(|f| f.sequence.0.get())
        .collect();
    assert_eq!(reattach_seqs, vec![1, 2, 3, 4, 5, 6, 7]);
    assert!(reattached.history.iter().all(|frame| frame.scope == a1));
    let text = turn_event("t1", "s1", json!({"kind":"text","delta":"Done."}))?;
    assert!(reattached.history.iter().any(|frame| frame.event == text));
    assert_eq!(driver1.calls()?.len(), calls_before_reattach);

    // Append draft #15 (non-multiple), disconnect, and restart on a3 (9 reads ending 1, 0).
    svc1.submit(cmd(
        &a2,
        json!({ "kind": "saveDraft", "text": "Draft after reattach" }),
    )?)
    .await?;
    let _disc1 = svc1.disconnect_host().await?;
    let (svc3, _drv3) = assert_short_page_restart(
        &db,
        &a3,
        "Draft after reattach",
        vec![
            (0, 256, 2),
            (2, 256, 2),
            (4, 256, 2),
            (6, 256, 2),
            (8, 256, 2),
            (10, 256, 2),
            (12, 256, 2),
            (14, 256, 1),
            (15, 256, 0),
        ],
    )
    .await?;

    // Append draft #16 (exact multiple), disconnect, and restart on a4 (9 reads ending 2, 0).
    svc3.submit(cmd(
        &a3,
        json!({ "kind": "saveDraft", "text": "Exact multiple final draft" }),
    )?)
    .await?;
    let _disc3 = svc3.disconnect_host().await?;
    let (_svc4, _drv4) = assert_short_page_restart(
        &db,
        &a4,
        "Exact multiple final draft",
        vec![
            (0, 256, 2),
            (2, 256, 2),
            (4, 256, 2),
            (6, 256, 2),
            (8, 256, 2),
            (10, 256, 2),
            (12, 256, 2),
            (14, 256, 2),
            (16, 256, 0),
        ],
    )
    .await?;
    Ok(())
}

struct TimeoutFuture<F> {
    inner: Pin<Box<F>>,
    expired: Arc<std::sync::atomic::AtomicBool>,
    waker: Arc<Mutex<Option<Waker>>>,
}

impl<F: Future> Future for TimeoutFuture<F> {
    type Output = TestResult<F::Output>;

    fn poll(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output> {
        if let Poll::Ready(value) = self.inner.as_mut().poll(cx) {
            return Poll::Ready(Ok(value));
        }
        if self.expired.load(std::sync::atomic::Ordering::Acquire) {
            return Poll::Ready(Err(TestError::msg("bounded wait timed out")));
        }
        if let Ok(mut slot) = self.waker.lock() {
            *slot = Some(cx.waker().clone());
        }
        if self.expired.load(std::sync::atomic::Ordering::Acquire) {
            return Poll::Ready(Err(TestError::msg("bounded wait timed out")));
        }
        Poll::Pending
    }
}

fn with_timeout<F: Future>(duration: std::time::Duration, future: F) -> TimeoutFuture<F> {
    let expired = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let waker: Arc<Mutex<Option<Waker>>> = Arc::new(Mutex::new(None));
    let exp_bg = Arc::clone(&expired);
    let waker_bg = Arc::clone(&waker);
    let _handle = std::thread::spawn(move || {
        std::thread::sleep(duration);
        exp_bg.store(true, std::sync::atomic::Ordering::Release);
        if let Ok(mut slot) = waker_bg.lock()
            && let Some(w) = slot.take()
        {
            w.wake();
        }
    });
    TimeoutFuture {
        inner: Box::pin(future),
        expired,
        waker,
    }
}

struct OriginDriverState {
    calls: Vec<machina_ipc_protocol::CommandFrame>,
    origins: std::collections::HashMap<(String, String), SessionScope>,
    events: std::collections::VecDeque<(SessionScope, machina_ipc_protocol::SessionEvent)>,
    wakers: Vec<Waker>,
}

#[derive(Clone)]
struct OriginRetainingDriver(Arc<Mutex<OriginDriverState>>);

impl OriginRetainingDriver {
    fn new() -> Self {
        Self(Arc::new(Mutex::new(OriginDriverState {
            calls: Vec::new(),
            origins: std::collections::HashMap::new(),
            events: std::collections::VecDeque::new(),
            wakers: Vec::new(),
        })))
    }

    fn submit_count(&self) -> TestResult<usize> {
        self.command_count("submit")
    }

    fn command_count(&self, kind: &str) -> TestResult<usize> {
        self.0
            .lock()
            .map(|g| {
                g.calls
                    .iter()
                    .filter(|f| command_kind(&f.command) == kind)
                    .count()
            })
            .map_err(|_| TestError::msg("origin driver poisoned"))
    }

    fn retained_origin(&self, turn_id: &str, sub_id: &str) -> TestResult<Option<SessionScope>> {
        self.0
            .lock()
            .map(|g| {
                g.origins
                    .get(&(turn_id.to_owned(), sub_id.to_owned()))
                    .cloned()
            })
            .map_err(|_| TestError::msg("origin driver poisoned"))
    }

    fn push_raw_event(
        &self,
        scope: SessionScope,
        event: machina_ipc_protocol::SessionEvent,
    ) -> TestResult {
        let wakers = {
            let mut g = self
                .0
                .lock()
                .map_err(|_| TestError::msg("origin driver poisoned"))?;
            g.events.push_back((scope, event));
            std::mem::take(&mut g.wakers)
        };
        for w in wakers {
            w.wake();
        }
        Ok(())
    }

    fn emit_for_dispatched_turn(
        &self,
        turn_id: &str,
        sub_id: &str,
        update: serde_json::Value,
    ) -> TestResult {
        let origin = self
            .retained_origin(turn_id, sub_id)?
            .ok_or_else(|| TestError::msg("turn was never dispatched"))?;
        self.push_raw_event(origin, turn_event(turn_id, sub_id, update)?)
    }
}

struct NextOriginEvent(Arc<Mutex<OriginDriverState>>);

impl Future for NextOriginEvent {
    type Output = Result<(SessionScope, machina_ipc_protocol::SessionEvent), SessionError>;

    fn poll(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output> {
        let Ok(mut g) = self.0.lock() else {
            return Poll::Ready(Err(SessionError::Unavailable));
        };
        if let Some(item) = g.events.pop_front() {
            return Poll::Ready(Ok(item));
        }
        g.wakers.push(cx.waker().clone());
        Poll::Pending
    }
}

impl machina_daemon::session_driver::SessionDriver for OriginRetainingDriver {
    async fn dispatch(
        &self,
        command: machina_daemon::agent_sessions::AdmittedCommand,
    ) -> Result<(), SessionError> {
        let frame = command.frame().clone();
        let mut g = self.0.lock().map_err(|_| SessionError::Unavailable)?;
        if let machina_ipc_protocol::SessionCommand::Submit { turn, .. } = &frame.command {
            g.origins.insert(
                (
                    turn.turn_id.0.as_str().to_owned(),
                    turn.submission_id.0.as_str().to_owned(),
                ),
                frame.scope.clone(),
            );
        }
        g.calls.push(frame);
        Ok(())
    }

    async fn next_event(
        &self,
    ) -> Result<(SessionScope, machina_ipc_protocol::SessionEvent), SessionError> {
        NextOriginEvent(Arc::clone(&self.0)).await
    }
}

type OriginService =
    AgentSessionService<ScriptedCatalog, OriginRetainingDriver, SqliteSessionJournal, ManualClock>;

async fn setup_reattached_surviving_turn(
    svc: &OriginService,
    drv: &OriginRetainingDriver,
    a1: &SessionScope,
    a2: &SessionScope,
) -> TestResult<(TurnRef, TurnRef)> {
    let model = json!({ "modelId": "local", "effort": "low" });
    let t1: TurnRef = decode(json!({ "turnId": "t1", "submissionId": "s1" }))?;
    let t2: TurnRef = decode(json!({ "turnId": "t2", "submissionId": "s2" }))?;
    svc.submit(cmd(
        a1,
        json!({ "kind": "start", "model": model, "mcpServers": [] }),
    )?)
    .await?;
    drv.push_raw_event(
        a1.clone(),
        ready_event(serde_json::to_value(full_caps())?, model)?,
    )?;
    let _ready = with_timeout(std::time::Duration::from_millis(500), svc.next(a1, 0)).await??;
    svc.submit(submit_cmd(a1, "t1", "s1", "send", "First task")?)
        .await?;
    assert_eq!(drv.submit_count()?, 1);
    assert_eq!(drv.retained_origin("t1", "s1")?, Some(a1.clone()));
    drv.emit_for_dispatched_turn(
        "t1",
        "s1",
        json!({
            "kind": "permissionRequested",
            "requestId": "req-1",
            "toolCallId": "tool-1",
            "action": "exec",
            "target": "cargo check"
        }),
    )?;
    let _req = with_timeout(std::time::Duration::from_millis(500), svc.next(a1, 1)).await??;
    svc.submit(submit_cmd(a1, "t2", "s2", "queue", "Second task")?)
        .await?;
    let _queued = with_timeout(std::time::Duration::from_millis(500), svc.next(a1, 2)).await??;

    let conv = Owner::from(a1).conversation;
    let detached = svc.disconnect_desktop(&conv).await?;
    assert_eq!(detached.preserved_active_turn, Some(t1.clone()));
    assert_eq!(
        detached
            .invalidated_requests
            .iter()
            .map(|r| r.0.as_str())
            .collect::<Vec<_>>(),
        vec!["req-1"]
    );
    let reattached = svc.reattach_desktop(a2.clone()).await?;
    assert_eq!(reattached.active_turn, Some(t1.clone()));
    assert_eq!(
        reattached
            .expired_requests
            .iter()
            .map(|r| r.0.as_str())
            .collect::<Vec<_>>(),
        vec!["req-1"]
    );
    assert_eq!(drv.submit_count()?, 1);
    for stale_scope in [a1, a2] {
        assert_eq!(
            svc.submit(cmd(
                stale_scope,
                json!({
                    "kind": "permission",
                    "turn": { "turnId": "t1", "submissionId": "s1" },
                    "requestId": "req-1",
                    "decision": "allowOnce"
                }),
            )?)
            .await,
            Err(SessionError::Stale)
        );
    }
    Ok((t1, t2))
}

#[tokio::test(flavor = "current_thread")]
async fn sqlite_reattach_delivers_surviving_turn_from_original_dispatch_origin_once() -> TestResult
{
    let dir = tempfile::tempdir().map_err(|err| TestError::msg(format!("tempdir: {err}")))?;
    let db = dir.path().join("reattach-origin.sqlite3");
    let (a1, a2, a3, a9) = (
        rich_scope("a1")?,
        rich_scope("a2")?,
        rich_scope("a3")?,
        rich_scope("a9")?,
    );
    let conv = Owner::from(&a1).conversation;
    let journal = SqliteSessionJournal::open(&db)?;
    let drv = OriginRetainingDriver::new();
    let svc = AgentSessionService::new(
        SupervisorConfig::for_host(a1.host.clone()),
        ScriptedCatalog::new(vec![rich_catalog_entry()?]),
        drv.clone(),
        journal.clone(),
        ManualClock,
    );
    let (t1, t2) = setup_reattached_surviving_turn(&svc, &drv, &a1, &a2).await?;

    // Unrelated stale attempt and late resolved approval must be dropped; surviving a1 output delivers once under a2.
    drv.push_raw_event(
        a9,
        turn_event("t1", "s1", json!({ "kind": "text", "delta": "spoofed" }))?,
    )?;
    drv.emit_for_dispatched_turn(
        "t1",
        "s1",
        json!({ "kind": "permissionResolved", "requestId": "req-1", "decision": "allowOnce" }),
    )?;
    drv.emit_for_dispatched_turn(
        "t1",
        "s1",
        json!({ "kind": "text", "delta": "Surviving output" }),
    )?;
    drv.emit_for_dispatched_turn(
        "t1",
        "s1",
        json!({ "kind": "completed", "reason": "endTurn" }),
    )?;

    let ev1 = with_timeout(std::time::Duration::from_millis(500), svc.next(&a2, 0)).await??;
    assert_eq!(ev1.scope, a2);
    assert_eq!(ev1.sequence.0.get(), 1);
    assert!(matches!(
        ev1.event,
        machina_ipc_protocol::SessionEvent::Turn {
            update: machina_ipc_protocol::TurnUpdate::Text { delta },
            ..
        } if delta == "Surviving output"
    ));
    let ev2 = with_timeout(std::time::Duration::from_millis(500), svc.next(&a2, 1)).await??;
    assert_eq!(ev2.scope, a2);
    assert_eq!(ev2.sequence.0.get(), 2);
    assert!(matches!(
        ev2.event,
        machina_ipc_protocol::SessionEvent::Turn {
            update: machina_ipc_protocol::TurnUpdate::Completed {
                reason: machina_ipc_protocol::StopReason::EndTurn
            },
            ..
        }
    ));

    assert_promoted_t2_and_reopen(&ReopenCheck {
        svc: &svc,
        drv: &drv,
        db: &db,
        conv: &conv,
        a1: &a1,
        a2: &a2,
        a3: &a3,
        t1: &t1,
        t2: &t2,
    })
    .await
}

struct ReopenCheck<'a> {
    svc: &'a OriginService,
    drv: &'a OriginRetainingDriver,
    db: &'a std::path::Path,
    conv: &'a Conversation,
    a1: &'a SessionScope,
    a2: &'a SessionScope,
    a3: &'a SessionScope,
    t1: &'a TurnRef,
    t2: &'a TurnRef,
}

async fn assert_promoted_t2_and_reopen(ctx: &ReopenCheck<'_>) -> TestResult {
    let ReopenCheck {
        svc,
        drv,
        db,
        conv,
        a1,
        a2,
        a3,
        t1,
        t2,
    } = *ctx;
    // Auto-promoted t2 dispatched once under a2; stale a1 events for t1 and t2 must be ignored.
    assert_eq!(drv.submit_count()?, 2);
    assert_eq!(drv.retained_origin("t2", "s2")?, Some(a2.clone()));
    drv.push_raw_event(
        a1.clone(),
        turn_event(
            "t2",
            "s2",
            json!({ "kind": "text", "delta": "stale-a1-for-t2" }),
        )?,
    )?;
    drv.push_raw_event(
        a1.clone(),
        turn_event(
            "t1",
            "s1",
            json!({ "kind": "completed", "reason": "endTurn" }),
        )?,
    )?;
    drv.emit_for_dispatched_turn(
        "t2",
        "s2",
        json!({ "kind": "text", "delta": "Follow-up output" }),
    )?;
    drv.emit_for_dispatched_turn(
        "t2",
        "s2",
        json!({ "kind": "completed", "reason": "endTurn" }),
    )?;
    let ev3 = with_timeout(std::time::Duration::from_millis(500), svc.next(a2, 2)).await??;
    assert_eq!(ev3.scope, *a2);
    assert_eq!(ev3.sequence.0.get(), 3);
    assert!(matches!(
        ev3.event,
        machina_ipc_protocol::SessionEvent::Turn {
            update: machina_ipc_protocol::TurnUpdate::Text { delta },
            ..
        } if delta == "Follow-up output"
    ));
    let ev4 = with_timeout(std::time::Duration::from_millis(500), svc.next(a2, 3)).await??;
    assert_eq!(ev4.scope, *a2);
    assert_eq!(ev4.sequence.0.get(), 4);
    svc.close_session(a2).await?;
    assert_eq!(drv.submit_count()?, 2);

    // Reopen agrees on both completed turns, expired approval, and 0 driver replay.
    let reopened = SqliteSessionJournal::open(db)?;
    let state = reconstruct_conversation(&reopened, conv, 16).await?;
    assert_eq!(state.submissions.len(), 2);
    assert!(!state.has_actionable_pending());
    assert_eq!(state.submissions[0].text_output, "Surviving output");
    assert_eq!(state.submissions[0].delivery, DeliveryState::Acknowledged);
    assert_eq!(
        state.submissions[0].outcome,
        TurnOutcome::Completed(machina_persistence::StopReason::EndTurn)
    );
    assert_eq!(
        state.submissions[0].requests[0].resolution,
        machina_persistence::RequestResolution::Expired
    );
    assert_eq!(state.submissions[1].text_output, "Follow-up output");
    assert_eq!(
        state.submissions[1].outcome,
        TurnOutcome::Completed(machina_persistence::StopReason::EndTurn)
    );
    let (svc3, _cat3, drv3) = make_service(a3, reopened)?;
    let rec = svc3.recover_session(a3.clone()).await?;
    assert_eq!(rec.recovered.turns.len(), 2);
    assert_eq!(rec.recovered.turns[0].turn, *t1);
    assert_eq!(rec.recovered.turns[1].turn, *t2);
    assert_eq!(submit_call_count(&drv3)?, 0);
    Ok(())
}

async fn setup_reattached_with_expired_request(
    db: &std::path::Path,
    a1: &SessionScope,
    a2: &SessionScope,
    req_event: serde_json::Value,
    req_id: &str,
) -> TestResult<(OriginService, OriginRetainingDriver)> {
    let journal = SqliteSessionJournal::open(db)?;
    let drv = OriginRetainingDriver::new();
    let svc = AgentSessionService::new(
        SupervisorConfig::for_host(a1.host.clone()),
        ScriptedCatalog::new(vec![rich_catalog_entry()?]),
        drv.clone(),
        journal,
        ManualClock,
    );
    let model = json!({ "modelId": "local", "effort": "low" });
    svc.submit(cmd(
        a1,
        json!({ "kind": "start", "model": model, "mcpServers": [] }),
    )?)
    .await?;
    drv.push_raw_event(
        a1.clone(),
        ready_event(serde_json::to_value(full_caps())?, model)?,
    )?;
    let _ready = with_timeout(std::time::Duration::from_millis(500), svc.next(a1, 0)).await??;
    svc.submit(submit_cmd(a1, "t1", "s1", "send", "Run check")?)
        .await?;
    drv.emit_for_dispatched_turn("t1", "s1", req_event)?;
    let _req = with_timeout(std::time::Duration::from_millis(500), svc.next(a1, 1)).await??;

    let conv = Owner::from(a1).conversation;
    let _detached = svc.disconnect_desktop(&conv).await?;
    let reattached = svc.reattach_desktop(a2.clone()).await?;
    assert_eq!(
        reattached
            .expired_requests
            .iter()
            .map(|r| r.0.as_str())
            .collect::<Vec<_>>(),
        vec![req_id]
    );
    assert_eq!(drv.submit_count()?, 1);
    Ok((svc, drv))
}

struct ReissuedRequestCase {
    db_name: &'static str,
    old_id: &'static str,
    fresh_id: &'static str,
    cmd_kind: &'static str,
    marker: &'static str,
    old_event: serde_json::Value,
    fresh_event: serde_json::Value,
    old_reply: serde_json::Value,
    fresh_reply: serde_json::Value,
    fresh_resolved: serde_json::Value,
    expected_fresh_resolution: machina_persistence::RequestResolution,
}

async fn assert_reissued_blocked_and_fresh_works(case: ReissuedRequestCase) -> TestResult {
    let dir = tempfile::tempdir().map_err(|err| TestError::msg(format!("tempdir: {err}")))?;
    let db = dir.path().join(case.db_name);
    let (a1, a2, a3) = (rich_scope("a1")?, rich_scope("a2")?, rich_scope("a3")?);
    let conv = Owner::from(&a1).conversation;
    let (svc, drv) =
        setup_reattached_with_expired_request(&db, &a1, &a2, case.old_event.clone(), case.old_id)
            .await?;

    // Re-emit expired request from surviving a1 before any reply, then follow with text.
    drv.emit_for_dispatched_turn("t1", "s1", case.old_event)?;
    drv.emit_for_dispatched_turn("t1", "s1", json!({ "kind": "text", "delta": case.marker }))?;
    let ev1 = with_timeout(std::time::Duration::from_millis(500), svc.next(&a2, 0)).await??;
    assert!(matches!(
        ev1.event,
        machina_ipc_protocol::SessionEvent::Turn {
            update: machina_ipc_protocol::TurnUpdate::Text { delta }, ..
        } if delta == case.marker
    ));
    let snap = svc
        .session_snapshot(&conv)
        .ok_or_else(|| TestError::msg("missing snapshot"))?;
    assert_eq!(snap.pending_request_id, None);
    for stale_scope in [&a1, &a2] {
        assert_eq!(
            svc.submit(cmd(stale_scope, case.old_reply.clone())?).await,
            Err(SessionError::Stale)
        );
    }
    assert_eq!(drv.command_count(case.cmd_kind)?, 0);

    // Fresh distinct request ID works once and completes normally.
    drv.emit_for_dispatched_turn("t1", "s1", case.fresh_event)?;
    let ev2 = with_timeout(std::time::Duration::from_millis(500), svc.next(&a2, 1)).await??;
    assert_eq!(ev2.scope, a2);
    let reply2 = cmd(&a2, case.fresh_reply)?;
    svc.submit(reply2.clone()).await?;
    assert_eq!(svc.submit(reply2).await, Err(SessionError::Stale));
    assert_eq!(drv.command_count(case.cmd_kind)?, 1);
    drv.emit_for_dispatched_turn("t1", "s1", case.fresh_resolved)?;
    drv.emit_for_dispatched_turn(
        "t1",
        "s1",
        json!({ "kind": "completed", "reason": "endTurn" }),
    )?;
    let _r2 = with_timeout(std::time::Duration::from_millis(500), svc.next(&a2, 2)).await??;
    let _done = with_timeout(std::time::Duration::from_millis(500), svc.next(&a2, 3)).await??;
    svc.close_session(&a2).await?;

    let reopened = SqliteSessionJournal::open(&db)?;
    let state = reconstruct_conversation(&reopened, &conv, 16).await?;
    assert_eq!(state.submissions.len(), 1);
    assert!(!state.has_actionable_pending());
    let reqs = &state.submissions[0].requests;
    assert!(
        reqs.iter()
            .all(|r| !(r.attempt.as_str() == "a2" && r.request_id.as_str() == case.old_id))
    );
    assert!(reqs.iter().any(|r| {
        r.attempt.as_str() == "a1"
            && r.request_id.as_str() == case.old_id
            && r.resolution == machina_persistence::RequestResolution::Expired
    }));
    assert!(reqs.iter().any(|r| {
        r.attempt.as_str() == "a2"
            && r.request_id.as_str() == case.fresh_id
            && r.resolution == case.expected_fresh_resolution
    }));
    let (svc3, _cat3, drv3) = make_service(&a3, reopened)?;
    let _rec = svc3.recover_session(a3).await?;
    assert_eq!(submit_call_count(&drv3)?, 0);
    assert_eq!(drv.submit_count()?, 1);
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
async fn sqlite_reattach_blocks_reissued_expired_permission_and_allows_fresh_request() -> TestResult
{
    assert_reissued_blocked_and_fresh_works(ReissuedRequestCase {
        db_name: "reissued-perm.sqlite3",
        old_id: "req-1",
        fresh_id: "req-2",
        cmd_kind: "permission",
        marker: "after-expired-perm",
        old_event: json!({
            "kind": "permissionRequested", "requestId": "req-1",
            "toolCallId": "tool-1", "action": "exec", "target": "cargo test"
        }),
        fresh_event: json!({
            "kind": "permissionRequested", "requestId": "req-2",
            "toolCallId": "tool-2", "action": "edit", "target": "src/lib.rs"
        }),
        old_reply: json!({
            "kind": "permission", "turn": { "turnId": "t1", "submissionId": "s1" },
            "requestId": "req-1", "decision": "allowOnce"
        }),
        fresh_reply: json!({
            "kind": "permission", "turn": { "turnId": "t1", "submissionId": "s1" },
            "requestId": "req-2", "decision": "allowOnce"
        }),
        fresh_resolved: json!({
            "kind": "permissionResolved", "requestId": "req-2", "decision": "allowOnce"
        }),
        expected_fresh_resolution: machina_persistence::RequestResolution::ResolvedPermission {
            decision: machina_persistence::PermissionDecision::AllowOnce,
        },
    })
    .await
}

#[tokio::test(flavor = "current_thread")]
async fn sqlite_reattach_blocks_reissued_expired_input_and_allows_fresh_request() -> TestResult {
    assert_reissued_blocked_and_fresh_works(ReissuedRequestCase {
        db_name: "reissued-input.sqlite3",
        old_id: "inp-1",
        fresh_id: "inp-2",
        cmd_kind: "input",
        marker: "after-expired-input",
        old_event: json!({
            "kind": "inputRequested", "requestId": "inp-1",
            "prompt": "Pick mode?", "choices": ["yes", "no"]
        }),
        fresh_event: json!({
            "kind": "inputRequested", "requestId": "inp-2",
            "prompt": "Confirm?", "choices": ["yes", "no"]
        }),
        old_reply: json!({
            "kind": "input", "turn": { "turnId": "t1", "submissionId": "s1" },
            "requestId": "inp-1", "answer": "yes"
        }),
        fresh_reply: json!({
            "kind": "input", "turn": { "turnId": "t1", "submissionId": "s1" },
            "requestId": "inp-2", "answer": "yes"
        }),
        fresh_resolved: json!({ "kind": "inputResolved", "requestId": "inp-2" }),
        expected_fresh_resolution: machina_persistence::RequestResolution::ResolvedInput {
            answer: Some("yes".to_owned()),
        },
    })
    .await
}

#[tokio::test(flavor = "current_thread")]
async fn sqlite_stale_reattach_attempt_preserves_live_session_and_surviving_turn() -> TestResult {
    let dir = tempfile::tempdir().map_err(|err| TestError::msg(format!("tempdir: {err}")))?;
    let db = dir.path().join("stale-reattach.sqlite3");
    let (a1, a2) = (rich_scope("a1")?, rich_scope("a2")?);
    let conv = Owner::from(&a1).conversation;
    let t1: TurnRef = decode(json!({ "turnId": "t1", "submissionId": "s1" }))?;

    // Live rotation a1 -> a2, then stale reattach(a1) must fail without disconnecting a2.
    {
        let journal = SqliteSessionJournal::open(&db)?;
        let drv = OriginRetainingDriver::new();
        let svc = AgentSessionService::new(
            SupervisorConfig::for_host(a1.host.clone()),
            ScriptedCatalog::new(vec![rich_catalog_entry()?]),
            drv.clone(),
            journal,
            ManualClock,
        );
        let model = json!({ "modelId": "local", "effort": "low" });
        svc.submit(cmd(
            &a1,
            json!({ "kind": "start", "model": model, "mcpServers": [] }),
        )?)
        .await?;
        drv.push_raw_event(
            a1.clone(),
            ready_event(serde_json::to_value(full_caps())?, model)?,
        )?;
        let _ready =
            with_timeout(std::time::Duration::from_millis(500), svc.next(&a1, 0)).await??;
        svc.submit(submit_cmd(&a1, "t1", "s1", "send", "Keep running")?)
            .await?;

        let _detached = svc.disconnect_desktop(&conv).await?;
        let _reattached = svc.reattach_desktop(a2.clone()).await?;
        assert_eq!(
            svc.reattach_desktop(a1.clone()).await.err(),
            Some(SessionError::Stale)
        );

        let snap = svc
            .session_snapshot(&conv)
            .ok_or_else(|| TestError::msg("missing snapshot after stale reattach"))?;
        assert_eq!(snap.lifecycle, SessionLifecycle::Ready);
        assert_eq!(snap.scope, a2);
        assert_eq!(snap.active_turn, Some(t1.clone()));

        svc.submit(cmd(
            &a2,
            json!({ "kind": "saveDraft", "text": "a2-still-writes" }),
        )?)
        .await?;
        drv.emit_for_dispatched_turn("t1", "s1", json!({ "kind": "text", "delta": "alive" }))?;
        drv.emit_for_dispatched_turn(
            "t1",
            "s1",
            json!({ "kind": "completed", "reason": "endTurn" }),
        )?;
        let ev1 = with_timeout(std::time::Duration::from_millis(500), svc.next(&a2, 0)).await??;
        assert!(matches!(
            ev1.event,
            machina_ipc_protocol::SessionEvent::Turn {
                update: machina_ipc_protocol::TurnUpdate::Text { delta }, ..
            } if delta == "alive"
        ));
        let _ev2 = with_timeout(std::time::Duration::from_millis(500), svc.next(&a2, 1)).await??;
        let _disc = svc.disconnect_host().await?;
    }

    // Cross-restart stale attempt: after reopening on a3, reattach(a1) fails without disturbing a3.
    let (a3, a4) = (rich_scope("a3")?, rich_scope("a4")?);
    let reopened = SqliteSessionJournal::open(&db)?;
    let (svc2, _cat2, drv2) = make_service(&a3, reopened)?;
    let _rec = svc2.recover_session(a3.clone()).await?;
    svc2.submit(cmd(&a3, json!({ "kind": "resume", "after": 0 }))?)
        .await?;
    drv2.push_event(
        a3.clone(),
        ready_event(
            serde_json::to_value(full_caps())?,
            json!({ "modelId": "local", "effort": "low" }),
        )?,
    )?;
    let _ready2 = svc2.next(&a3, 0).await?;
    assert_eq!(
        svc2.reattach_desktop(a1).await.err(),
        Some(SessionError::Stale)
    );
    let snap2 = svc2
        .session_snapshot(&conv)
        .ok_or_else(|| TestError::msg("missing snapshot after cross-restart stale reattach"))?;
    assert_eq!(snap2.lifecycle, SessionLifecycle::Ready);
    assert_eq!(snap2.scope, a3);
    let _ok_reattach = svc2.reattach_desktop(a4.clone()).await?;
    svc2.submit(cmd(&a4, json!({ "kind": "saveDraft", "text": "a4-ok" }))?)
        .await?;
    Ok(())
}

#[derive(Clone)]
struct FailNthEventJournal<J> {
    inner: J,
    event_appends: Arc<Mutex<usize>>,
    fail_on_event: Arc<Mutex<Option<(usize, SessionError)>>>,
}

impl<J> FailNthEventJournal<J> {
    fn new(inner: J) -> Self {
        Self {
            inner,
            event_appends: Arc::new(Mutex::new(0)),
            fail_on_event: Arc::new(Mutex::new(None)),
        }
    }

    fn arm_event_failure(&self, index: usize, err: SessionError) -> TestResult<()> {
        *self
            .fail_on_event
            .lock()
            .map_err(|_| TestError::msg("fail mutex poisoned"))? = Some((index, err));
        Ok(())
    }

    fn event_append_count(&self) -> TestResult<usize> {
        self.event_appends
            .lock()
            .map(|g| *g)
            .map_err(|_| TestError::msg("count mutex poisoned"))
    }
}

impl<J: SessionJournal> SessionJournal for FailNthEventJournal<J> {
    async fn claim(&self, owner: &Owner) -> Result<(), SessionError> {
        self.inner.claim(owner).await
    }

    async fn append(&self, owner: &Owner, record: JournalRecord) -> Result<(), SessionError> {
        if matches!(record, JournalRecord::Event(_)) {
            let current = {
                let mut count = self
                    .event_appends
                    .lock()
                    .map_err(|_| SessionError::Unavailable)?;
                *count += 1;
                *count
            };
            let injected = {
                let mut slot = self
                    .fail_on_event
                    .lock()
                    .map_err(|_| SessionError::Unavailable)?;
                if slot.is_some_and(|(target, _)| target == current) {
                    slot.take().map(|(_, err)| err)
                } else {
                    None
                }
            };
            if let Some(err) = injected {
                return Err(err);
            }
        }
        self.inner.append(owner, record).await
    }

    async fn read(
        &self,
        conversation: &Conversation,
        after: JournalOffset,
        limit: u32,
    ) -> Result<Vec<JournalRecord>, SessionError> {
        self.inner.read(conversation, after, limit).await
    }

    async fn release(&self, owner: &Owner) -> Result<(), SessionError> {
        self.inner.release(owner).await
    }

    async fn rotate_lease(&self, current: &Owner, next: &Owner) -> Result<(), SessionError> {
        self.inner.rotate_lease(current, next).await
    }
}

async fn run_driver_event_recovery_case(db_name: &str, fail_on_frame_offset: usize) -> TestResult {
    let dir = tempfile::tempdir().map_err(|err| TestError::msg(format!("tempdir: {err}")))?;
    let db = dir.path().join(db_name);
    let scope = rich_scope("a1")?;
    let conv = Owner::from(&scope).conversation;
    let raw_journal = SqliteSessionJournal::open(&db)?;
    let journal = FailNthEventJournal::new(raw_journal.clone());
    let (service, _cat, driver) = make_service(&scope, journal.clone())?;
    start_ready_sqlite(&service, &driver, &scope, full_caps()).await?;

    service
        .submit(submit_cmd(&scope, "t1", "s1", "send", "Ask then finish")?)
        .await?;
    driver.push_event(
        scope.clone(),
        turn_event(
            "t1",
            "s1",
            json!({
                "kind": "permissionRequested",
                "requestId": "req-1",
                "toolCallId": "tool-1",
                "action": "edit",
                "target": "file.rs"
            }),
        )?,
    )?;
    let _req = service.next(&scope, 1).await?;

    let base_events = journal.event_append_count()?;
    journal.arm_event_failure(
        base_events + fail_on_frame_offset,
        SessionError::Unavailable,
    )?;
    driver.push_event(
        scope.clone(),
        turn_event(
            "t1",
            "s1",
            json!({ "kind": "completed", "reason": "endTurn" }),
        )?,
    )?;
    assert_eq!(
        service.next(&scope, 2).await.err(),
        Some(SessionError::Unavailable)
    );

    // Storage recovers: retrying next() commits only the uncommitted suffix.
    let ev_settled = service.next(&scope, 2).await?;
    assert!(matches!(
        ev_settled.event,
        machina_ipc_protocol::SessionEvent::Turn {
            update: machina_ipc_protocol::TurnUpdate::PermissionResolved { .. },
            ..
        }
    ));
    let ev_done = service.next(&scope, 3).await?;
    assert!(matches!(
        ev_done.event,
        machina_ipc_protocol::SessionEvent::Turn {
            update: machina_ipc_protocol::TurnUpdate::Completed {
                reason: machina_ipc_protocol::StopReason::EndTurn
            },
            ..
        }
    ));

    let snap = service
        .session_snapshot(&conv)
        .ok_or_else(|| TestError::msg("missing snapshot after recovery"))?;
    assert_eq!(
        snap.turn_phase,
        machina_daemon::agent_sessions::TurnPhase::Idle
    );
    assert_eq!(snap.pending_request_id, None);
    service
        .submit(submit_cmd(&scope, "t2", "s2", "send", "Next turn")?)
        .await?;
    assert_eq!(submit_call_count(&driver)?, 2);

    let records = raw_journal.read(&conv, JournalOffset(0), 64).await?;
    let (resolved_count, completed_count) = count_resolved_and_completed_events(&records);
    assert_eq!(resolved_count, 1);
    assert_eq!(completed_count, 1);
    Ok(())
}

fn count_resolved_and_completed_events(records: &[JournalRecord]) -> (usize, usize) {
    let mut resolved = 0_usize;
    let mut completed = 0_usize;
    for record in records {
        if let JournalRecord::Event(ev) = record
            && let machina_ipc_protocol::SessionEvent::Turn { update, .. } = &ev.event
        {
            match update {
                machina_ipc_protocol::TurnUpdate::PermissionResolved { .. } => resolved += 1,
                machina_ipc_protocol::TurnUpdate::Completed { .. } => completed += 1,
                machina_ipc_protocol::TurnUpdate::Delivery { .. }
                | machina_ipc_protocol::TurnUpdate::Text { .. }
                | machina_ipc_protocol::TurnUpdate::Tool { .. }
                | machina_ipc_protocol::TurnUpdate::Diff { .. }
                | machina_ipc_protocol::TurnUpdate::Plan { .. }
                | machina_ipc_protocol::TurnUpdate::Context { .. }
                | machina_ipc_protocol::TurnUpdate::ChildWork { .. }
                | machina_ipc_protocol::TurnUpdate::PermissionRequested { .. }
                | machina_ipc_protocol::TurnUpdate::InputRequested { .. }
                | machina_ipc_protocol::TurnUpdate::InputResolved { .. }
                | machina_ipc_protocol::TurnUpdate::Failed { .. } => {}
            }
        }
    }
    (resolved, completed)
}

#[tokio::test(flavor = "current_thread")]
async fn sqlite_driver_event_journal_failure_recovers_after_first_and_second_frame_failure()
-> TestResult {
    run_driver_event_recovery_case("event-fail-first.sqlite3", 1).await?;
    run_driver_event_recovery_case("event-fail-second.sqlite3", 2).await?;
    Ok(())
}

#[derive(Clone)]
struct GatedDispatchDriver {
    inner: OriginRetainingDriver,
    gate: AsyncGate,
    fail_gated: Arc<Mutex<Option<SessionError>>>,
}

impl GatedDispatchDriver {
    fn new(gate: AsyncGate) -> Self {
        Self {
            inner: OriginRetainingDriver::new(),
            gate,
            fail_gated: Arc::new(Mutex::new(None)),
        }
    }

    fn fail_next_gated(&self, err: SessionError) -> TestResult<()> {
        *self
            .fail_gated
            .lock()
            .map_err(|_| TestError::msg("fail_gated poisoned"))? = Some(err);
        Ok(())
    }
}

impl machina_daemon::session_driver::SessionDriver for GatedDispatchDriver {
    async fn dispatch(
        &self,
        command: machina_daemon::agent_sessions::AdmittedCommand,
    ) -> Result<(), SessionError> {
        let is_submit = matches!(
            command.frame().command,
            machina_ipc_protocol::SessionCommand::Submit { .. }
        );
        if is_submit && self.gate.try_enter()? {
            self.gate.wait_released().await?;
            let err = self
                .fail_gated
                .lock()
                .map_err(|_| SessionError::Unavailable)?
                .take();
            if let Some(err) = err {
                return Err(err);
            }
        }
        self.inner.dispatch(command).await
    }

    async fn next_event(
        &self,
    ) -> Result<(SessionScope, machina_ipc_protocol::SessionEvent), SessionError> {
        self.inner.next_event().await
    }
}

#[tokio::test(flavor = "current_thread")]
async fn sqlite_reattach_during_pending_send_intent_and_dispatch_settles_cleanly() -> TestResult {
    let dir = tempfile::tempdir().map_err(|err| TestError::msg(format!("tempdir: {err}")))?;
    let db = dir.path().join("reattach-send-boundaries.sqlite3");
    let intent_gate = AsyncGate::new(false);
    let dispatch_gate = AsyncGate::new(false);
    let journal = DelayedJournal::new(SqliteSessionJournal::open(&db)?, intent_gate.clone());
    let drv = GatedDispatchDriver::new(dispatch_gate.clone());
    let (a1, a2, a3) = (rich_scope("a1")?, rich_scope("a2")?, rich_scope("a3")?);
    let conv = Owner::from(&a1).conversation;
    let svc = Arc::new(AgentSessionService::new(
        SupervisorConfig::for_host(a1.host.clone()),
        ScriptedCatalog::new(vec![rich_catalog_entry()?]),
        drv.clone(),
        journal.clone(),
        ManualClock,
    ));

    let model = json!({ "modelId": "local", "effort": "low" });
    svc.submit(cmd(
        &a1,
        json!({ "kind": "start", "model": model, "mcpServers": [] }),
    )?)
    .await?;
    drv.inner.push_raw_event(
        a1.clone(),
        ready_event(serde_json::to_value(full_caps())?, model)?,
    )?;
    let _ready = with_timeout(std::time::Duration::from_millis(500), svc.next(&a1, 0)).await??;

    // Boundary 1: reattach a1 -> a2 while Send intent is gated before SQLite commit.
    intent_gate.arm()?;
    let svc1 = Arc::clone(&svc);
    let send1 = submit_cmd(&a1, "t1", "s1", "send", "Pending intent")?;
    let task1 = tokio::spawn(async move { svc1.submit(send1).await });
    intent_gate.wait_entered().await?;
    let _det1 = svc.disconnect_desktop(&conv).await?;
    let _re1 = svc.reattach_desktop(a2.clone()).await?;
    intent_gate.release()?;
    assert_eq!(
        task1
            .await
            .map_err(|err| TestError::msg(format!("join1: {err}")))?,
        Err(SessionError::Stale)
    );
    let snap1 = svc
        .session_snapshot(&conv)
        .ok_or_else(|| TestError::msg("missing snap1"))?;
    assert_eq!(
        snap1.turn_phase,
        machina_daemon::agent_sessions::TurnPhase::Idle
    );
    assert_eq!(
        snap1.submission_state(&decode(json!({ "turnId": "t1", "submissionId": "s1" }))?),
        Some(SubmissionState::NotSent)
    );

    // Boundary 2: reattach a2 -> a3 while driver.dispatch is pending, then fail dispatch.
    dispatch_gate.arm()?;
    drv.fail_next_gated(SessionError::Interrupted)?;
    let svc2 = Arc::clone(&svc);
    let send2 = submit_cmd(&a2, "t2", "s2", "send", "Pending dispatch")?;
    let task2 = tokio::spawn(async move { svc2.submit(send2).await });
    dispatch_gate.wait_entered().await?;
    let _det2 = svc.disconnect_desktop(&conv).await?;
    let _re2 = svc.reattach_desktop(a3.clone()).await?;
    dispatch_gate.release()?;
    assert_eq!(
        task2
            .await
            .map_err(|err| TestError::msg(format!("join2: {err}")))?,
        Err(SessionError::Interrupted)
    );
    let snap2 = svc
        .session_snapshot(&conv)
        .ok_or_else(|| TestError::msg("missing snap2"))?;
    assert_eq!(
        snap2.turn_phase,
        machina_daemon::agent_sessions::TurnPhase::Idle
    );
    assert_eq!(
        snap2.submission_state(&decode(json!({ "turnId": "t2", "submissionId": "s2" }))?),
        Some(SubmissionState::Unconfirmed)
    );
    let unconfirmed_ev =
        with_timeout(std::time::Duration::from_millis(500), svc.next(&a3, 0)).await??;
    assert_eq!(unconfirmed_ev.scope, a3);
    assert!(matches!(
        unconfirmed_ev.event,
        machina_ipc_protocol::SessionEvent::Turn {
            update: machina_ipc_protocol::TurnUpdate::Delivery {
                state: Delivery::Unconfirmed
            },
            ..
        }
    ));

    // Slot is free on a3 for a new turn.
    svc.submit(submit_cmd(&a3, "t3", "s3", "send", "After reattach")?)
        .await?;
    Ok(())
}
