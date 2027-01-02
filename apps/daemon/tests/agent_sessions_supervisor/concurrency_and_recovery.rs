//! Deterministic concurrency and recovery regressions for the session supervisor.

use crate::harness::{
    CallLog, ManualClock, ScriptedCatalog, TestError, TestResult, cmd, decode, full_caps,
    ready_event, rich_catalog_entry, rich_scope, scope_with, submit_cmd, turn_event,
};
use machina_daemon::{
    agent_sessions::{
        AdmittedCommand, AgentSessionService, QueueStatus, SessionLifecycle, SubmissionState,
        SupervisorConfig, TurnPhase,
    },
    session_driver::SessionDriver,
    session_journal::{JournalOffset, JournalRecord, SessionJournal},
    transport::HostChannel,
};
use machina_domain::session::{Conversation, SessionScope as Owner};
use machina_ipc_protocol::{
    CommandFrame, Delivery, SessionCommand, SessionError, SessionEvent, SessionScope, StopReason,
    TurnRef, TurnUpdate,
};
use serde_json::json;
use std::{
    collections::{HashMap, VecDeque},
    future::Future,
    pin::Pin,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    task::{Context, Poll, Waker},
    time::Duration,
};

struct GateState {
    blocked: bool,
    entered: bool,
    released: bool,
    entered_wakers: Vec<Waker>,
    release_wakers: Vec<Waker>,
}

#[derive(Clone)]
struct Gate(Arc<Mutex<GateState>>);

impl Gate {
    fn open() -> Self {
        Self(Arc::new(Mutex::new(GateState {
            blocked: false,
            entered: false,
            released: true,
            entered_wakers: Vec::new(),
            release_wakers: Vec::new(),
        })))
    }

    fn arm(&self) -> TestResult<()> {
        let mut g = self.0.lock().map_err(|_| TestError::msg("gate poisoned"))?;
        g.blocked = true;
        g.entered = false;
        g.released = false;
        Ok(())
    }

    fn release(&self) -> TestResult<()> {
        let wakers = {
            let mut g = self.0.lock().map_err(|_| TestError::msg("gate poisoned"))?;
            g.blocked = false;
            g.released = true;
            std::mem::take(&mut g.release_wakers)
        };
        for w in wakers {
            w.wake();
        }
        Ok(())
    }

    fn try_enter(&self) -> Result<bool, SessionError> {
        let wakers = {
            let mut g = self.0.lock().map_err(|_| SessionError::Unavailable)?;
            if !g.blocked {
                return Ok(false);
            }
            g.entered = true;
            std::mem::take(&mut g.entered_wakers)
        };
        for w in wakers {
            w.wake();
        }
        Ok(true)
    }

    fn wait_released(&self) -> GateWait {
        GateWait {
            state: Arc::clone(&self.0),
        }
    }
}

struct GateWait {
    state: Arc<Mutex<GateState>>,
}

impl Future for GateWait {
    type Output = Result<(), SessionError>;

    fn poll(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output> {
        let Ok(mut g) = self.state.lock() else {
            return Poll::Ready(Err(SessionError::Unavailable));
        };
        if g.released {
            return Poll::Ready(Ok(()));
        }
        g.release_wakers.push(cx.waker().clone());
        Poll::Pending
    }
}

struct TimeoutFuture<F> {
    inner: Pin<Box<F>>,
    expired: Arc<AtomicBool>,
    waker: Arc<Mutex<Option<Waker>>>,
}

impl<F: Future> Future for TimeoutFuture<F> {
    type Output = TestResult<F::Output>;

    fn poll(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output> {
        if let Poll::Ready(v) = self.inner.as_mut().poll(cx) {
            return Poll::Ready(Ok(v));
        }
        if self.expired.load(Ordering::Acquire) {
            return Poll::Ready(Err(TestError::msg("bounded wait timed out")));
        }
        if let Ok(mut slot) = self.waker.lock() {
            *slot = Some(cx.waker().clone());
        }
        if self.expired.load(Ordering::Acquire) {
            return Poll::Ready(Err(TestError::msg("bounded wait timed out")));
        }
        Poll::Pending
    }
}

fn with_timeout<F: Future>(duration: Duration, future: F) -> TimeoutFuture<F> {
    let expired = Arc::new(AtomicBool::new(false));
    let waker: Arc<Mutex<Option<Waker>>> = Arc::new(Mutex::new(None));
    let exp_bg = Arc::clone(&expired);
    let waker_bg = Arc::clone(&waker);
    let _handle = std::thread::spawn(move || {
        std::thread::sleep(duration);
        exp_bg.store(true, Ordering::Release);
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

fn poll_once<F: Future>(fut: Pin<&mut F>) -> Poll<F::Output> {
    let waker = Waker::noop();
    let mut cx = Context::from_waker(waker);
    fut.poll(&mut cx)
}

#[derive(Clone, Copy)]
enum IntentGateMode {
    BeforeAppend,
    AfterAppend,
}

struct ControlledJournalState {
    records: Vec<JournalRecord>,
    owners: HashMap<Conversation, Owner>,
    intent_gate: Option<(Gate, IntentGateMode, Option<SessionError>)>,
    intent_gate_attempt: Option<String>,
    event_gate: Option<Gate>,
    fail_next_intent: Option<SessionError>,
}

#[derive(Clone)]
struct ControlledJournal(Arc<Mutex<ControlledJournalState>>);

impl ControlledJournal {
    fn new() -> Self {
        Self(Arc::new(Mutex::new(ControlledJournalState {
            records: Vec::new(),
            owners: HashMap::new(),
            intent_gate: None,
            intent_gate_attempt: None,
            event_gate: None,
            fail_next_intent: None,
        })))
    }

    fn arm_intent_gate(
        &self,
        gate: Gate,
        mode: IntentGateMode,
        attempt: Option<&str>,
        err: Option<SessionError>,
    ) -> TestResult<()> {
        gate.arm()?;
        let mut g = self
            .0
            .lock()
            .map_err(|_| TestError::msg("journal poisoned"))?;
        g.intent_gate = Some((gate, mode, err));
        g.intent_gate_attempt = attempt.map(ToOwned::to_owned);
        Ok(())
    }

    fn arm_event_gate(&self, gate: Gate) -> TestResult<()> {
        gate.arm()?;
        self.0
            .lock()
            .map_err(|_| TestError::msg("journal poisoned"))?
            .event_gate = Some(gate);
        Ok(())
    }

    fn records(&self) -> TestResult<Vec<JournalRecord>> {
        self.0
            .lock()
            .map(|g| g.records.clone())
            .map_err(|_| TestError::msg("journal poisoned"))
    }

    fn active_owner(&self, conv: &Conversation) -> TestResult<Option<Owner>> {
        self.0
            .lock()
            .map(|g| g.owners.get(conv).cloned())
            .map_err(|_| TestError::msg("journal poisoned"))
    }

    fn count_unconfirmed_delivery_events(&self) -> TestResult<usize> {
        Ok(self
            .records()?
            .iter()
            .filter(|r| {
                matches!(
                    r,
                    JournalRecord::Event(ev)
                        if matches!(
                            ev.event,
                            SessionEvent::Turn {
                                update: TurnUpdate::Delivery {
                                    state: Delivery::Unconfirmed
                                },
                                ..
                            }
                        )
                )
            })
            .count())
    }

    fn count_timeout_events(&self) -> TestResult<usize> {
        Ok(self
            .records()?
            .iter()
            .filter(|r| {
                matches!(
                    r,
                    JournalRecord::Event(ev)
                        if matches!(
                            ev.event,
                            SessionEvent::Turn {
                                update: TurnUpdate::Failed {
                                    error: SessionError::Timeout
                                },
                                ..
                            }
                        )
                )
            })
            .count())
    }
}

impl SessionJournal for ControlledJournal {
    async fn claim(&self, owner: &Owner) -> Result<(), SessionError> {
        let mut g = self.0.lock().map_err(|_| SessionError::Unavailable)?;
        if let Some(current) = g.owners.get(&owner.conversation)
            && current != owner
        {
            return Err(SessionError::Conflict);
        }
        g.owners.insert(owner.conversation.clone(), owner.clone());
        Ok(())
    }

    async fn append(&self, owner: &Owner, record: JournalRecord) -> Result<(), SessionError> {
        if matches!(record, JournalRecord::Intent(_)) {
            let matching_gate = {
                let mut g = self.0.lock().map_err(|_| SessionError::Unavailable)?;
                let matches_attempt = g
                    .intent_gate_attempt
                    .as_deref()
                    .is_none_or(|a| a == owner.attempt.as_str());
                if matches_attempt {
                    g.intent_gate.take().inspect(|_| {
                        g.intent_gate_attempt = None;
                    })
                } else {
                    None
                }
            };
            if let Some((gate, IntentGateMode::BeforeAppend, err)) = matching_gate {
                if gate.try_enter()? {
                    gate.wait_released().await?;
                }
                if let Some(err) = err {
                    return Err(err);
                }
            } else if let Some((gate, IntentGateMode::AfterAppend, err)) = matching_gate {
                {
                    let mut g = self.0.lock().map_err(|_| SessionError::Unavailable)?;
                    if g.owners.get(&owner.conversation) != Some(owner) {
                        return Err(SessionError::Stale);
                    }
                    g.records.push(record);
                }
                if gate.try_enter()? {
                    gate.wait_released().await?;
                }
                return err.map_or(Ok(()), Err);
            }
            let mut g = self.0.lock().map_err(|_| SessionError::Unavailable)?;
            if g.owners.get(&owner.conversation) != Some(owner) {
                return Err(SessionError::Stale);
            }
            if let Some(err) = g.fail_next_intent.take() {
                return Err(err);
            }
            g.records.push(record);
            return Ok(());
        }

        let event_gate = self
            .0
            .lock()
            .map_err(|_| SessionError::Unavailable)?
            .event_gate
            .take();
        if let Some(gate) = event_gate
            && gate.try_enter()?
        {
            gate.wait_released().await?;
        }
        let mut g = self.0.lock().map_err(|_| SessionError::Unavailable)?;
        if g.owners.get(&owner.conversation) != Some(owner) {
            return Err(SessionError::Stale);
        }
        g.records.push(record);
        Ok(())
    }

    async fn read(
        &self,
        conversation: &Conversation,
        after: JournalOffset,
        limit: u32,
    ) -> Result<Vec<JournalRecord>, SessionError> {
        let g = self.0.lock().map_err(|_| SessionError::Unavailable)?;
        Ok(g.records
            .iter()
            .filter(|r| {
                let scope = match r {
                    JournalRecord::Intent(cmd) => &cmd.scope,
                    JournalRecord::Event(ev) => &ev.scope,
                };
                Owner::from(scope).conversation == *conversation
            })
            .skip(usize::try_from(after.0).map_err(|_| SessionError::Invalid)?)
            .take(limit as usize)
            .cloned()
            .collect())
    }

    async fn release(&self, owner: &Owner) -> Result<(), SessionError> {
        let mut g = self.0.lock().map_err(|_| SessionError::Unavailable)?;
        if g.owners.get(&owner.conversation) == Some(owner) {
            g.owners.remove(&owner.conversation);
        }
        Ok(())
    }

    async fn rotate_lease(&self, current: &Owner, next: &Owner) -> Result<(), SessionError> {
        let mut g = self.0.lock().map_err(|_| SessionError::Unavailable)?;
        if g.owners.get(&current.conversation) != Some(current) {
            return Err(SessionError::Stale);
        }
        g.owners.insert(next.conversation.clone(), next.clone());
        Ok(())
    }
}

struct DispatchRule {
    attempt: Option<String>,
    turn_id: Option<String>,
    gate: Gate,
    result: Result<(), SessionError>,
}

struct ControlledDriverState {
    calls: Vec<CommandFrame>,
    events: VecDeque<(SessionScope, SessionEvent)>,
    rules: VecDeque<DispatchRule>,
    fail_next: Option<SessionError>,
}

#[derive(Clone)]
struct ControlledDriver(Arc<Mutex<ControlledDriverState>>);

impl ControlledDriver {
    fn new() -> Self {
        Self(Arc::new(Mutex::new(ControlledDriverState {
            calls: Vec::new(),
            events: VecDeque::new(),
            rules: VecDeque::new(),
            fail_next: None,
        })))
    }

    fn arm_dispatch(
        &self,
        gate: Gate,
        attempt: Option<&str>,
        turn_id: Option<&str>,
        result: Result<(), SessionError>,
    ) -> TestResult<()> {
        gate.arm()?;
        self.0
            .lock()
            .map_err(|_| TestError::msg("driver poisoned"))?
            .rules
            .push_back(DispatchRule {
                attempt: attempt.map(ToOwned::to_owned),
                turn_id: turn_id.map(ToOwned::to_owned),
                gate,
                result,
            });
        Ok(())
    }

    fn fail_next_dispatch(&self, err: SessionError) -> TestResult<()> {
        self.0
            .lock()
            .map_err(|_| TestError::msg("driver poisoned"))?
            .fail_next = Some(err);
        Ok(())
    }

    fn push_event(&self, scope: SessionScope, event: SessionEvent) -> TestResult<()> {
        self.0
            .lock()
            .map_err(|_| TestError::msg("driver poisoned"))?
            .events
            .push_back((scope, event));
        Ok(())
    }

    fn count_kind(&self, matcher: fn(&SessionCommand) -> bool) -> TestResult<usize> {
        self.0
            .lock()
            .map(|g| g.calls.iter().filter(|f| matcher(&f.command)).count())
            .map_err(|_| TestError::msg("driver poisoned"))
    }
}

impl SessionDriver for ControlledDriver {
    async fn dispatch(&self, command: AdmittedCommand) -> Result<(), SessionError> {
        let frame = command.frame().clone();
        let (matched, immediate_err) = {
            let mut g = self.0.lock().map_err(|_| SessionError::Unavailable)?;
            g.calls.push(frame.clone());
            let idx = g.rules.iter().position(|r| {
                let attempt_ok = r
                    .attempt
                    .as_deref()
                    .is_none_or(|a| a == frame.scope.attempt_id.0.as_str());
                let turn_ok = match (&r.turn_id, &frame.command) {
                    (None, _) => true,
                    (Some(tid), SessionCommand::Submit { turn, .. }) => {
                        turn.turn_id.0.as_str() == tid
                    }
                    (Some(_), _) => false,
                };
                attempt_ok && turn_ok
            });
            let rule = idx.and_then(|i| g.rules.remove(i));
            let err = if rule.is_none() {
                g.fail_next.take()
            } else {
                None
            };
            (rule, err)
        };
        if let Some(rule) = matched {
            if rule.gate.try_enter()? {
                rule.gate.wait_released().await?;
            }
            return rule.result;
        }
        immediate_err.map_or(Ok(()), Err)
    }

    async fn next_event(&self) -> Result<(SessionScope, SessionEvent), SessionError> {
        self.0
            .lock()
            .map_err(|_| SessionError::Unavailable)?
            .events
            .pop_front()
            .ok_or(SessionError::Interrupted)
    }
}

type ControlledService =
    AgentSessionService<ScriptedCatalog, ControlledDriver, ControlledJournal, ManualClock>;

fn make_harness(
    scope: &SessionScope,
) -> TestResult<(
    ControlledService,
    ControlledDriver,
    ControlledJournal,
    ManualClock,
)> {
    let entry = rich_catalog_entry()?;
    let catalog = ScriptedCatalog::new(vec![entry], CallLog::default());
    let driver = ControlledDriver::new();
    let journal = ControlledJournal::new();
    let clock = ManualClock::default();
    let service = AgentSessionService::new(
        SupervisorConfig::for_host(scope.host.clone()),
        catalog,
        driver.clone(),
        journal.clone(),
        clock.clone(),
    );
    Ok((service, driver, journal, clock))
}

async fn start_ready(
    service: &ControlledService,
    driver: &ControlledDriver,
    scope: &SessionScope,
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
        ready_event(serde_json::to_value(full_caps())?, model)?,
    )?;
    let _ready = service.next(scope, 0).await?;
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
async fn stale_timeout_snapshot_cannot_retire_newer_cancelling_turn() -> TestResult {
    let scope = rich_scope("a1")?;
    let conv = Owner::from(&scope).conversation;
    let (service, driver, journal, clock) = make_harness(&scope)?;
    start_ready(&service, &driver, &scope).await?;

    service
        .submit(submit_cmd(&scope, "t1", "s1", "send", "Turn A")?)
        .await?;
    driver.push_event(
        scope.clone(),
        turn_event(
            "t1",
            "s1",
            json!({ "kind": "delivery", "state": "acknowledged" }),
        )?,
    )?;
    let _ack1 = service.next(&scope, 1).await?;
    service
        .submit(cmd(
            &scope,
            json!({ "kind": "stop", "turn": { "turnId": "t1", "submissionId": "s1" } }),
        )?)
        .await?;

    // Pause A's Completed(Cancelled) inside event journaling so _event_guard stays held.
    let event_gate = Gate::open();
    journal.arm_event_gate(event_gate.clone())?;
    driver.push_event(
        scope.clone(),
        turn_event(
            "t1",
            "s1",
            json!({ "kind": "completed", "reason": "cancelled" }),
        )?,
    )?;
    let mut next_cancel_fut = Box::pin(service.next(&scope, 2));
    assert!(matches!(poll_once(next_cancel_fut.as_mut()), Poll::Pending));

    // Expire A's deadline and snapshot A inside check_timeouts(), parking on _event_guard.
    clock.advance(Duration::from_secs(5))?;
    let mut stale_timeout_fut = Box::pin(service.check_timeouts());
    assert!(matches!(
        poll_once(stale_timeout_fut.as_mut()),
        Poll::Pending
    ));

    // Let A complete, then start and cancel B with a fresh future deadline (10s).
    event_gate.release()?;
    let _cancelled = with_timeout(Duration::from_millis(500), next_cancel_fut).await??;
    service
        .submit(submit_cmd(&scope, "t2", "s2", "send", "Turn B")?)
        .await?;
    driver.push_event(
        scope.clone(),
        turn_event(
            "t2",
            "s2",
            json!({ "kind": "delivery", "state": "acknowledged" }),
        )?,
    )?;
    let _ack2 = service.next(&scope, 3).await?;
    service
        .submit(cmd(
            &scope,
            json!({ "kind": "stop", "turn": { "turnId": "t2", "submissionId": "s2" } }),
        )?)
        .await?;

    // Resume A's stale timeout check: it must not retire B or append timeout frames.
    let actions = with_timeout(Duration::from_millis(500), stale_timeout_fut).await??;
    assert!(actions.is_empty());
    let snap = service
        .session_snapshot(&conv)
        .ok_or_else(|| TestError::msg("missing snapshot"))?;
    let t2: TurnRef = decode(json!({ "turnId": "t2", "submissionId": "s2" }))?;
    assert_eq!(snap.lifecycle, SessionLifecycle::Ready);
    assert_eq!(snap.turn_phase, TurnPhase::Cancelling);
    assert_eq!(snap.active_turn, Some(t2));
    assert_eq!(journal.count_timeout_events()?, 0);
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
async fn delayed_old_start_and_resume_errors_cannot_mutate_replacement_session() -> TestResult {
    // Part 1: delayed Start(a1) dispatch error after a2 is Ready.
    let (a1, a2) = (rich_scope("a1")?, rich_scope("a2")?);
    let conv = Owner::from(&a1).conversation;
    let (service, driver, journal, _clock) = make_harness(&a1)?;
    let start_gate = Gate::open();
    driver.arm_dispatch(
        start_gate.clone(),
        Some("a1"),
        None,
        Err(SessionError::Unavailable),
    )?;
    let model = json!({ "modelId": "local", "effort": "low" });
    let mut old_start = Box::pin(service.submit(cmd(
        &a1,
        json!({ "kind": "start", "model": model, "mcpServers": [] }),
    )?));
    assert!(matches!(poll_once(old_start.as_mut()), Poll::Pending));
    let _d = service.disconnect_host().await?;
    start_ready(&service, &driver, &a2).await?;
    start_gate.release()?;
    assert_eq!(
        with_timeout(Duration::from_millis(500), old_start).await?,
        Err(SessionError::Unavailable)
    );
    let snap = service
        .session_snapshot(&conv)
        .ok_or_else(|| TestError::msg("missing a2 snapshot"))?;
    assert_eq!(snap.lifecycle, SessionLifecycle::Ready);
    assert_eq!(snap.scope, a2);
    assert_eq!(journal.active_owner(&conv)?, Some(Owner::from(&a2)));

    // Part 2: delayed Resume(r1) dispatch error after r2 is Ready.
    let (r1, r2) = (rich_scope("r1")?, rich_scope("r2")?);
    let _d2 = service.disconnect_host().await?;
    let _rec = service.recover_session(r1.clone()).await?;
    let resume_gate = Gate::open();
    driver.arm_dispatch(
        resume_gate.clone(),
        Some("r1"),
        None,
        Err(SessionError::Unavailable),
    )?;
    let mut old_resume =
        Box::pin(service.submit(cmd(&r1, json!({ "kind": "resume", "after": 0 }))?));
    assert!(matches!(poll_once(old_resume.as_mut()), Poll::Pending));
    let _d3 = service.disconnect_host().await?;
    start_ready(&service, &driver, &r2).await?;
    resume_gate.release()?;
    assert_eq!(
        with_timeout(Duration::from_millis(500), old_resume).await?,
        Err(SessionError::Unavailable)
    );
    let snap2 = service
        .session_snapshot(&conv)
        .ok_or_else(|| TestError::msg("missing r2 snapshot"))?;
    assert_eq!(snap2.lifecycle, SessionLifecycle::Ready);
    assert_eq!(snap2.scope, r2);
    assert_eq!(journal.active_owner(&conv)?, Some(Owner::from(&r2)));

    // Part 3: pre-dispatch Resume ownership revalidation skips dispatch after disconnect.
    let r3 = rich_scope("r3")?;
    let _d4 = service.disconnect_host().await?;
    let _rec3 = service.recover_session(r3.clone()).await?;
    let before_resumes = driver.count_kind(|c| matches!(c, SessionCommand::Resume { .. }))?;
    let intent_gate = Gate::open();
    journal.arm_intent_gate(
        intent_gate.clone(),
        IntentGateMode::BeforeAppend,
        Some("r3"),
        None,
    )?;
    let mut pending_resume =
        Box::pin(service.submit(cmd(&r3, json!({ "kind": "resume", "after": 0 }))?));
    assert!(matches!(poll_once(pending_resume.as_mut()), Poll::Pending));
    let _d5 = service.disconnect_host().await?;
    intent_gate.release()?;
    assert_eq!(
        with_timeout(Duration::from_millis(500), pending_resume).await?,
        Err(SessionError::Stale)
    );
    assert_eq!(
        driver.count_kind(|c| matches!(c, SessionCommand::Resume { .. }))?,
        before_resumes
    );
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
async fn concurrent_resumes_on_recovered_session_reserve_once_and_release_on_failure_or_cancel()
-> TestResult {
    let scope = rich_scope("a1")?;
    let conv = Owner::from(&scope).conversation;
    let (service, driver, journal, _clock) = make_harness(&scope)?;
    let _rec = service.recover_session(scope.clone()).await?;

    // First Resume reserves Resuming while intent append is pending; second gets Conflict.
    let gate1 = Gate::open();
    journal.arm_intent_gate(
        gate1.clone(),
        IntentGateMode::BeforeAppend,
        Some("a1"),
        Some(SessionError::Unavailable),
    )?;
    let mut first = Box::pin(service.submit(cmd(&scope, json!({ "kind": "resume", "after": 0 }))?));
    assert!(matches!(poll_once(first.as_mut()), Poll::Pending));
    assert_eq!(
        service
            .submit(cmd(&scope, json!({ "kind": "resume", "after": 0 }))?)
            .await,
        Err(SessionError::Conflict)
    );
    gate1.release()?;
    assert_eq!(
        with_timeout(Duration::from_millis(500), first).await?,
        Err(SessionError::Unavailable)
    );
    assert_eq!(
        service
            .session_snapshot(&conv)
            .ok_or_else(|| TestError::msg("missing snapshot after append failure"))?
            .lifecycle,
        SessionLifecycle::Recovered
    );
    assert_eq!(
        driver.count_kind(|c| matches!(c, SessionCommand::Resume { .. }))?,
        0
    );

    // Dropping a pending Resume rolls back Resuming -> Recovered so a retry succeeds.
    let gate2 = Gate::open();
    journal.arm_intent_gate(
        gate2.clone(),
        IntentGateMode::BeforeAppend,
        Some("a1"),
        None,
    )?;
    {
        let mut cancelled =
            Box::pin(service.submit(cmd(&scope, json!({ "kind": "resume", "after": 0 }))?));
        assert!(matches!(poll_once(cancelled.as_mut()), Poll::Pending));
        assert_eq!(
            service
                .session_snapshot(&conv)
                .ok_or_else(|| TestError::msg("missing snapshot while resuming"))?
                .lifecycle,
            SessionLifecycle::Resuming
        );
    }
    assert_eq!(
        service
            .session_snapshot(&conv)
            .ok_or_else(|| TestError::msg("missing snapshot after cancel"))?
            .lifecycle,
        SessionLifecycle::Recovered
    );
    gate2.release()?;
    service
        .submit(cmd(&scope, json!({ "kind": "resume", "after": 0 }))?)
        .await?;
    assert_eq!(
        driver.count_kind(|c| matches!(c, SessionCommand::Resume { .. }))?,
        1
    );
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
async fn reattach_at_pending_intent_and_dispatch_boundaries_settles_without_wedging_slot()
-> TestResult {
    // Subcase A: post-commit intent append completes after reattach -> continues cleanly.
    let (a1, a2) = (rich_scope("a1")?, rich_scope("a2")?);
    let conv = Owner::from(&a1).conversation;
    let (service, driver, journal, _clock) = make_harness(&a1)?;
    start_ready(&service, &driver, &a1).await?;
    let intent_gate = Gate::open();
    journal.arm_intent_gate(
        intent_gate.clone(),
        IntentGateMode::AfterAppend,
        Some("a1"),
        None,
    )?;
    let mut send1 = Box::pin(service.submit(submit_cmd(&a1, "t1", "s1", "send", "Keep going")?));
    assert!(matches!(poll_once(send1.as_mut()), Poll::Pending));
    let _d = service.disconnect_desktop(&conv).await?;
    let _r = service.reattach_desktop(a2.clone()).await?;
    intent_gate.release()?;
    with_timeout(Duration::from_millis(500), send1).await??;
    assert_eq!(
        service
            .session_snapshot(&conv)
            .ok_or_else(|| TestError::msg("missing snapshot"))?
            .turn_phase,
        TurnPhase::AwaitingAck
    );
    driver.push_event(
        a1.clone(),
        turn_event(
            "t1",
            "s1",
            json!({ "kind": "completed", "reason": "endTurn" }),
        )?,
    )?;
    let _done = service.next(&a2, 0).await?;
    assert_eq!(
        service
            .session_snapshot(&conv)
            .ok_or_else(|| TestError::msg("missing idle snapshot"))?
            .turn_phase,
        TurnPhase::Idle
    );

    // Subcase B: delayed dispatch error from old turn cannot touch replacement turn.
    let g_t2 = Gate::open();
    driver.arm_dispatch(
        g_t2.clone(),
        Some("a2"),
        Some("t2"),
        Err(SessionError::Interrupted),
    )?;
    let mut send2 = Box::pin(service.submit(submit_cmd(&a2, "t2", "s2", "send", "Old turn")?));
    assert!(matches!(poll_once(send2.as_mut()), Poll::Pending));
    driver.push_event(
        a2.clone(),
        turn_event(
            "t2",
            "s2",
            json!({ "kind": "completed", "reason": "endTurn" }),
        )?,
    )?;
    let _c2 = service.next(&a2, 1).await?;
    let g_t3 = Gate::open();
    driver.arm_dispatch(g_t3.clone(), Some("a2"), Some("t3"), Ok(()))?;
    let mut send3 = Box::pin(service.submit(submit_cmd(&a2, "t3", "s3", "send", "New turn")?));
    assert!(matches!(poll_once(send3.as_mut()), Poll::Pending));
    g_t2.release()?;
    assert_eq!(
        with_timeout(Duration::from_millis(500), send2).await?,
        Err(SessionError::Interrupted)
    );
    let t3: TurnRef = decode(json!({ "turnId": "t3", "submissionId": "s3" }))?;
    let snap = service
        .session_snapshot(&conv)
        .ok_or_else(|| TestError::msg("missing t3 snapshot"))?;
    assert_eq!(snap.active_turn, Some(t3));
    assert_eq!(snap.turn_phase, TurnPhase::Dispatching);
    assert_eq!(journal.count_unconfirmed_delivery_events()?, 0);
    g_t3.release()?;
    with_timeout(Duration::from_millis(500), send3).await??;
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
async fn late_dispatch_error_preserves_acknowledged_and_completed_driver_evidence() -> TestResult {
    // Case 1: acknowledged before delayed dispatch error.
    let s1 = scope_with("ack-race", 7, "a1")?;
    let c1 = Owner::from(&s1).conversation;
    let t1: TurnRef = decode(json!({ "turnId": "t1", "submissionId": "s1" }))?;
    let (svc1, drv1, j1, _clk1) = make_harness(&s1)?;
    start_ready(&svc1, &drv1, &s1).await?;
    let g1 = Gate::open();
    drv1.arm_dispatch(
        g1.clone(),
        Some("a1"),
        Some("t1"),
        Err(SessionError::Interrupted),
    )?;
    let mut send1 = Box::pin(svc1.submit(submit_cmd(&s1, "t1", "s1", "send", "Ack first")?));
    assert!(matches!(poll_once(send1.as_mut()), Poll::Pending));
    drv1.push_event(
        s1.clone(),
        turn_event(
            "t1",
            "s1",
            json!({ "kind": "delivery", "state": "acknowledged" }),
        )?,
    )?;
    let _ack = svc1.next(&s1, 1).await?;
    g1.release()?;
    assert_eq!(
        with_timeout(Duration::from_millis(500), send1).await?,
        Err(SessionError::Interrupted)
    );
    let snap1 = svc1
        .session_snapshot(&c1)
        .ok_or_else(|| TestError::msg("missing snap1"))?;
    assert_eq!(snap1.turn_phase, TurnPhase::Running);
    assert_eq!(
        snap1.submission_state(&t1),
        Some(SubmissionState::Acknowledged)
    );
    assert_eq!(snap1.queue_status, QueueStatus::Active);
    assert_eq!(j1.count_unconfirmed_delivery_events()?, 0);

    // Case 2: completed before delayed dispatch error.
    let s2 = scope_with("done-race", 7, "a1")?;
    let c2 = Owner::from(&s2).conversation;
    let (svc2, drv2, j2, _clk2) = make_harness(&s2)?;
    start_ready(&svc2, &drv2, &s2).await?;
    let g2 = Gate::open();
    drv2.arm_dispatch(
        g2.clone(),
        Some("a1"),
        Some("t1"),
        Err(SessionError::Interrupted),
    )?;
    let mut send2 = Box::pin(svc2.submit(submit_cmd(&s2, "t1", "s1", "send", "Done first")?));
    assert!(matches!(poll_once(send2.as_mut()), Poll::Pending));
    drv2.push_event(
        s2.clone(),
        turn_event(
            "t1",
            "s1",
            json!({ "kind": "completed", "reason": "endTurn" }),
        )?,
    )?;
    let _done = svc2.next(&s2, 1).await?;
    g2.release()?;
    assert_eq!(
        with_timeout(Duration::from_millis(500), send2).await?,
        Err(SessionError::Interrupted)
    );
    let snap2 = svc2
        .session_snapshot(&c2)
        .ok_or_else(|| TestError::msg("missing snap2"))?;
    assert_eq!(snap2.turn_phase, TurnPhase::Idle);
    assert_eq!(
        snap2.submission_state(&t1),
        Some(SubmissionState::Completed(StopReason::EndTurn))
    );
    assert_eq!(snap2.queue_status, QueueStatus::Active);
    assert_eq!(j2.count_unconfirmed_delivery_events()?, 0);
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
async fn idle_queue_submission_settles_when_promoted_dispatch_fails() -> TestResult {
    let scope = rich_scope("a1")?;
    let conv = Owner::from(&scope).conversation;
    let t1: TurnRef = decode(json!({ "turnId": "t1", "submissionId": "s1" }))?;
    let (service, driver, journal, _clock) = make_harness(&scope)?;
    start_ready(&service, &driver, &scope).await?;
    driver.fail_next_dispatch(SessionError::Interrupted)?;

    let res = with_timeout(
        Duration::from_millis(500),
        service.submit(submit_cmd(&scope, "t1", "s1", "queue", "Promote now")?),
    )
    .await?;
    assert_eq!(res, Err(SessionError::Interrupted));
    let snap = service
        .session_snapshot(&conv)
        .ok_or_else(|| TestError::msg("missing snapshot"))?;
    assert_eq!(snap.turn_phase, TurnPhase::Idle);
    assert_eq!(snap.queue_status, QueueStatus::Paused);
    assert_eq!(
        snap.submission_state(&t1),
        Some(SubmissionState::Unconfirmed)
    );
    assert_eq!(journal.count_unconfirmed_delivery_events()?, 1);
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
async fn pending_promotion_dispatch_does_not_block_unrelated_conversation_events() -> TestResult {
    let s_a = scope_with("conv-a", 7, "a1")?;
    let s_b = scope_with("conv-b", 7, "b1")?;
    let (service, driver, _journal, _clock) = make_harness(&s_a)?;
    start_ready(&service, &driver, &s_a).await?;
    start_ready(&service, &driver, &s_b).await?;
    service
        .submit(submit_cmd(&s_a, "t1", "s1", "send", "A first")?)
        .await?;
    service
        .submit(submit_cmd(&s_a, "t2", "s2", "queue", "A second")?)
        .await?;
    let _queued = service.next(&s_a, 1).await?;
    service
        .submit(submit_cmd(&s_b, "tb", "sb", "send", "B task")?)
        .await?;

    // Gate A's promoted t2 dispatch and deliver A's completion plus B's text event.
    let promo_gate = Gate::open();
    driver.arm_dispatch(promo_gate.clone(), Some("a1"), Some("t2"), Ok(()))?;
    driver.push_event(
        s_a.clone(),
        turn_event(
            "t1",
            "s1",
            json!({ "kind": "completed", "reason": "endTurn" }),
        )?,
    )?;
    driver.push_event(
        s_b.clone(),
        turn_event("tb", "sb", json!({ "kind": "text", "delta": "b-first" }))?,
    )?;

    // Scenario 1: B pumps A's completion first and still gets its own event immediately.
    let ev_b1 = with_timeout(Duration::from_millis(500), service.next(&s_b, 1)).await??;
    assert!(matches!(
        ev_b1.event,
        SessionEvent::Turn {
            update: TurnUpdate::Text { delta }, ..
        } if delta == "b-first"
    ));

    // Scenario 2: A enters pending promotion dispatch while B delivers another event.
    let mut a_next = Box::pin(service.next(&s_a, 2));
    assert!(matches!(poll_once(a_next.as_mut()), Poll::Pending));
    driver.push_event(
        s_b.clone(),
        turn_event(
            "tb",
            "sb",
            json!({ "kind": "text", "delta": "b-while-a-dispatches" }),
        )?,
    )?;
    let ev_b2 = with_timeout(Duration::from_millis(500), service.next(&s_b, 2)).await??;
    assert!(matches!(
        ev_b2.event,
        SessionEvent::Turn {
            update: TurnUpdate::Text { delta }, ..
        } if delta == "b-while-a-dispatches"
    ));

    promo_gate.release()?;
    let ev_a = with_timeout(Duration::from_millis(500), a_next).await??;
    assert!(matches!(
        ev_a.event,
        SessionEvent::Turn {
            update: TurnUpdate::Completed {
                reason: StopReason::EndTurn
            },
            ..
        }
    ));
    Ok(())
}

#[tokio::test]
async fn host_loss_before_dispatch_records_not_sent_without_driver_write() -> TestResult {
    let scope = rich_scope("a1")?;
    let conv = Owner::from(&scope).conversation;
    let (service, driver, journal, _clock) = make_harness(&scope)?;
    start_ready(&service, &driver, &scope).await?;
    let gate = Gate::open();
    journal.arm_intent_gate(gate.clone(), IntentGateMode::BeforeAppend, Some("a1"), None)?;
    let mut send = Box::pin(service.submit(submit_cmd(&scope, "t1", "s1", "send", "first")?));
    assert!(matches!(poll_once(send.as_mut()), Poll::Pending));
    let report = service.disconnect_host().await?;
    gate.release()?;
    assert_eq!(send.await, Err(SessionError::Stale));
    assert!(report.unconfirmed_turns.is_empty());
    let state = service
        .session_snapshot(&conv)
        .ok_or_else(|| TestError::msg("missing snapshot"))?;
    let turn = decode(json!({"turnId":"t1","submissionId":"s1"}))?;
    assert_eq!(
        state.submission_state(&turn),
        Some(SubmissionState::NotSent)
    );
    assert_eq!(
        driver.count_kind(|c| matches!(c, SessionCommand::Submit { .. }))?,
        0
    );
    Ok(())
}

#[tokio::test]
async fn running_peer_loss_expires_decision_and_pauses_queued_send() -> TestResult {
    let scope = rich_scope("a1")?;
    let conv = Owner::from(&scope).conversation;
    let (service, driver, _journal, _clock) = make_harness(&scope)?;
    start_ready(&service, &driver, &scope).await?;
    service
        .submit(submit_cmd(&scope, "t1", "s1", "send", "first")?)
        .await?;
    driver.push_event(scope.clone(),turn_event("t1","s1",json!({"kind":"permissionRequested","requestId":"r1","toolCallId":"tool","action":"edit","target":"file"}))?)?;
    let _request = service.next(&scope, 1).await?;
    service
        .submit(submit_cmd(&scope, "t2", "s2", "queue", "second")?)
        .await?;
    let report = service.disconnect_session(&conv).await?;
    assert_eq!(report.expired_requests, vec![decode(json!("r1"))?]);
    assert!(report.interrupted_turn.is_some());
    let state = service
        .session_snapshot(&conv)
        .ok_or_else(|| TestError::msg("missing snapshot"))?;
    assert_eq!(state.queue_status, QueueStatus::Paused);
    assert_eq!(state.queue_len, 1);
    assert!(state.pending_request_id.is_none());
    let decision = cmd(
        &scope,
        json!({"kind":"permission","requestId":"r1","turn":{"turnId":"t1","submissionId":"s1"},"decision":"allowOnce"}),
    )?;
    assert_eq!(service.submit(decision).await, Err(SessionError::Stale));
    assert_eq!(
        driver.count_kind(|c| matches!(c, SessionCommand::Submit { .. }))?,
        1
    );
    assert_eq!(
        driver.count_kind(|c| matches!(c, SessionCommand::Permission { .. }))?,
        0
    );
    Ok(())
}
