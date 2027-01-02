use machina_desktop_tauri::{AgentHostBridge, BridgeFuture, HostBridgeState};
use machina_ipc_protocol::{
    CatalogQuery, CatalogReply, CommandFrame, EventFrame, HostSessionSnapshot, RequestId,
    SessionError, SessionScope,
};
use serde_json::json;
use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};
use tokio::sync::oneshot;

const WAIT_TIMEOUT: Duration = Duration::from_secs(2);
const ASSERT_STILL_OPEN_TIMEOUT: Duration = Duration::from_millis(500);

type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;

fn req_id(raw: &str) -> Result<RequestId> {
    Ok(serde_json::from_value(json!(raw))?)
}

fn scope(session: &str) -> Result<SessionScope> {
    Ok(serde_json::from_value(json!({
        "host": { "kind": "windows" },
        "worktreeId": "Oak/t",
        "providerId": "sample",
        "profileId": 7,
        "sessionId": session,
        "attemptId": "a1"
    }))?)
}

fn event(session: &str, seq: u32, delta: &str) -> Result<EventFrame> {
    Ok(serde_json::from_value(json!({
        "protocolVersion": 1,
        "scope": scope(session)?,
        "sequence": seq,
        "event": {
            "kind": "turn",
            "turn": { "turnId": "t1", "submissionId": "s1" },
            "update": { "kind": "text", "delta": delta }
        }
    }))?)
}

struct GatedNextPlan {
    started_tx: Option<oneshot::Sender<()>>,
    cancelled_tx: Option<oneshot::Sender<()>>,
    release_drop_rx: Option<oneshot::Receiver<()>>,
    deliver_rx: Option<oneshot::Receiver<EventFrame>>,
}

struct ControlledBridge {
    plans: Mutex<HashMap<String, std::collections::VecDeque<GatedNextPlan>>>,
    next_calls: AtomicUsize,
}

impl ControlledBridge {
    fn new() -> Self {
        Self {
            plans: Mutex::new(HashMap::new()),
            next_calls: AtomicUsize::new(0),
        }
    }

    fn enqueue(&self, session: &str, plan: GatedNextPlan) {
        if let Ok(mut guard) = self.plans.lock() {
            guard.entry(session.to_owned()).or_default().push_back(plan);
        }
    }

    fn pop(&self, session: &str) -> Option<GatedNextPlan> {
        self.plans
            .lock()
            .ok()
            .and_then(|mut guard| guard.get_mut(session).and_then(|q| q.pop_front()))
    }
}

impl AgentHostBridge for ControlledBridge {
    fn discover(&self, _query: CatalogQuery) -> BridgeFuture<'_, CatalogReply> {
        Box::pin(async { Err(SessionError::Unavailable) })
    }

    fn submit(&self, _frame: CommandFrame) -> BridgeFuture<'_, ()> {
        Box::pin(async { Err(SessionError::Unavailable) })
    }

    fn next(
        &self,
        scope: SessionScope,
        _after: u32,
        mut cancel: oneshot::Receiver<()>,
    ) -> BridgeFuture<'_, EventFrame> {
        self.next_calls.fetch_add(1, Ordering::SeqCst);
        let session = scope.session_id.0.as_str().to_owned();
        let plan = self.pop(&session);
        Box::pin(async move {
            let Some(mut plan) = plan else {
                return Err(SessionError::Unavailable);
            };
            if let Some(tx) = plan.started_tx.take()
                && tx.send(()).is_err()
            {
                // Test observer dropped.
            }
            let (_unused_tx, never_rx) = oneshot::channel::<EventFrame>();
            let mut deliver_rx = plan.deliver_rx.take().unwrap_or(never_rx);
            tokio::select! {
                ev = &mut deliver_rx => ev.map_err(|_| SessionError::Unavailable),
                received = &mut cancel => { received.map_err(|_| SessionError::Unavailable)?;
                    if let Some(tx) = plan.cancelled_tx.take()
                        && tx.send(()).is_err()
                    {
                        // Test observer dropped.
                    }
                    if let Some(release_rx) = plan.release_drop_rx.take()
                        && release_rx.await.is_err()
                    {
                        // Test released by drop.
                    }
                    Err(SessionError::Interrupted)
                }
            }
        })
    }

    fn snapshot(&self, _scope: SessionScope) -> BridgeFuture<'_, HostSessionSnapshot> {
        Box::pin(async { Err(SessionError::Unavailable) })
    }
}

fn spawn_next(
    state: &Arc<HostBridgeState>,
    session: &str,
    id: &str,
) -> Result<tokio::task::JoinHandle<std::result::Result<EventFrame, SessionError>>> {
    let st = Arc::clone(state);
    let sc = scope(session)?;
    let rid = req_id(id)?;
    Ok(tokio::spawn(async move { st.next(sc, 0, rid).await }))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cleanup_drop_after_cancel_does_not_strip_new_registration_and_keeps_sibling_alive()
-> Result<()> {
    let bridge = Arc::new(ControlledBridge::new());
    let state = Arc::new(HostBridgeState::new(bridge.clone()));
    let shared = req_id("shared-req")?;

    let (w1_started_tx, w1_started_rx) = oneshot::channel();
    let (w1_cancelled_tx, w1_cancelled_rx) = oneshot::channel();
    let (w1_release_tx, w1_release_rx) = oneshot::channel();
    bridge.enqueue(
        "sess-a",
        GatedNextPlan {
            started_tx: Some(w1_started_tx),
            cancelled_tx: Some(w1_cancelled_tx),
            release_drop_rx: Some(w1_release_rx),
            deliver_rx: None,
        },
    );

    let (sib_started_tx, sib_started_rx) = oneshot::channel();
    let (sib_ev_tx, sib_ev_rx) = oneshot::channel();
    bridge.enqueue(
        "sess-sib",
        GatedNextPlan {
            started_tx: Some(sib_started_tx),
            cancelled_tx: None,
            release_drop_rx: None,
            deliver_rx: Some(sib_ev_rx),
        },
    );

    let w1 = spawn_next(&state, "sess-a", "shared-req")?;
    let sib = spawn_next(&state, "sess-sib", "sib-req")?;
    tokio::time::timeout(WAIT_TIMEOUT, w1_started_rx).await??;
    tokio::time::timeout(WAIT_TIMEOUT, sib_started_rx).await??;

    state
        .cancel_next(&shared)
        .map_err(|err| format!("cancel failed: {err:?}"))?;
    tokio::time::timeout(WAIT_TIMEOUT, w1_cancelled_rx).await??;

    let (w2_started_tx, w2_started_rx) = oneshot::channel();
    bridge.enqueue(
        "sess-b",
        GatedNextPlan {
            started_tx: Some(w2_started_tx),
            cancelled_tx: None,
            release_drop_rx: None,
            deliver_rx: None,
        },
    );
    let w2 = spawn_next(&state, "sess-b", "shared-req")?;
    tokio::time::timeout(WAIT_TIMEOUT, w2_started_rx).await??;

    if w1_release_tx.send(()).is_err() {
        return Err("failed to release w1".into());
    }
    assert!(matches!(
        tokio::time::timeout(WAIT_TIMEOUT, w1).await??,
        Err(SessionError::Interrupted)
    ));

    state
        .cancel_next(&shared)
        .map_err(|err| format!("cancel failed: {err:?}"))?;
    let w2_res = tokio::time::timeout(ASSERT_STILL_OPEN_TIMEOUT, w2)
        .await
        .map_err(|_| "fresh wait cancel was stripped by old CancelCleanupGuard drop")??;
    assert!(matches!(w2_res, Err(SessionError::Interrupted)));

    if sib_ev_tx.send(event("sess-sib", 1, "alive")?).is_err() {
        return Err("failed to deliver sibling event".into());
    }
    let sib_ev = tokio::time::timeout(WAIT_TIMEOUT, sib)
        .await??
        .map_err(|err| format!("wait failed: {err:?}"))?;
    assert_eq!(sib_ev.sequence.0.get(), 1);
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn fresh_wait_completes_after_old_cleanup_race() -> Result<()> {
    let bridge = Arc::new(ControlledBridge::new());
    let state = Arc::new(HostBridgeState::new(bridge.clone()));
    let shared = req_id("race-req")?;

    let (w1_started_tx, w1_started_rx) = oneshot::channel();
    let (w1_cancelled_tx, w1_cancelled_rx) = oneshot::channel();
    let (w1_release_tx, w1_release_rx) = oneshot::channel();
    bridge.enqueue(
        "old-a",
        GatedNextPlan {
            started_tx: Some(w1_started_tx),
            cancelled_tx: Some(w1_cancelled_tx),
            release_drop_rx: Some(w1_release_rx),
            deliver_rx: None,
        },
    );
    let w1 = spawn_next(&state, "old-a", "race-req")?;
    tokio::time::timeout(WAIT_TIMEOUT, w1_started_rx).await??;

    state
        .cancel_next(&shared)
        .map_err(|err| format!("cancel failed: {err:?}"))?;
    tokio::time::timeout(WAIT_TIMEOUT, w1_cancelled_rx).await??;

    let (w2_started_tx, w2_started_rx) = oneshot::channel();
    let (w2_ev_tx, w2_ev_rx) = oneshot::channel();
    bridge.enqueue(
        "new-b",
        GatedNextPlan {
            started_tx: Some(w2_started_tx),
            cancelled_tx: None,
            release_drop_rx: None,
            deliver_rx: Some(w2_ev_rx),
        },
    );
    let w2 = spawn_next(&state, "new-b", "race-req")?;
    tokio::time::timeout(WAIT_TIMEOUT, w2_started_rx).await??;

    if w1_release_tx.send(()).is_err() {
        return Err("failed to release w1".into());
    }
    assert!(matches!(
        tokio::time::timeout(WAIT_TIMEOUT, w1).await??,
        Err(SessionError::Interrupted)
    ));
    if w2_ev_tx.send(event("new-b", 1, "ok")?).is_err() {
        return Err("failed to deliver w2 event".into());
    }
    assert_eq!(
        tokio::time::timeout(WAIT_TIMEOUT, w2)
            .await??
            .map_err(|err| format!("wait failed: {err:?}"))?
            .sequence
            .0
            .get(),
        1
    );

    Ok(())
}

#[tokio::test]
async fn late_cancel_after_completion_is_distinct_from_genuine_early_cancel() -> Result<()> {
    let bridge = Arc::new(ControlledBridge::new());
    let state = Arc::new(HostBridgeState::new(bridge.clone()));
    let done_id = req_id("done-req")?;
    let (done_ev_tx, done_ev_rx) = oneshot::channel();
    bridge.enqueue(
        "done-sess",
        GatedNextPlan {
            started_tx: None,
            cancelled_tx: None,
            release_drop_rx: None,
            deliver_rx: Some(done_ev_rx),
        },
    );
    let done_wait = spawn_next(&state, "done-sess", "done-req")?;
    if done_ev_tx.send(event("done-sess", 1, "finished")?).is_err() {
        return Err("failed to deliver done event".into());
    }
    assert_eq!(
        tokio::time::timeout(WAIT_TIMEOUT, done_wait)
            .await??
            .map_err(|err| format!("wait failed: {err:?}"))?
            .sequence
            .0
            .get(),
        1
    );

    state
        .cancel_next(&done_id)
        .map_err(|err| format!("cancel failed: {err:?}"))?;

    let (after_ev_tx, after_ev_rx) = oneshot::channel();
    bridge.enqueue(
        "after-sess",
        GatedNextPlan {
            started_tx: None,
            cancelled_tx: None,
            release_drop_rx: None,
            deliver_rx: Some(after_ev_rx),
        },
    );
    let after_wait = spawn_next(&state, "after-sess", "done-req")?;
    if after_ev_tx.send(event("after-sess", 1, "fresh")?).is_err() {
        return Err("failed to deliver after event".into());
    }
    let after_res = tokio::time::timeout(WAIT_TIMEOUT, after_wait).await??;
    assert_eq!(
        after_res
            .map_err(|err| format!("delayed cancel poisoned fresh wait: {err:?}"))?
            .sequence
            .0
            .get(),
        1
    );

    let calls_before_early = bridge.next_calls.load(Ordering::SeqCst);
    state
        .cancel_next(&req_id("genuine-early")?)
        .map_err(|err| format!("cancel failed: {err:?}"))?;
    assert!(matches!(
        state
            .next(scope("early-sess")?, 0, req_id("genuine-early")?)
            .await,
        Err(SessionError::Interrupted)
    ));
    assert_eq!(bridge.next_calls.load(Ordering::SeqCst), calls_before_early);
    Ok(())
}
