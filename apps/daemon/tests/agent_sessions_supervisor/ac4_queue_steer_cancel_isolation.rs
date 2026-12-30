//! AC4 — Queue follow-ups, steer only when explicitly supported, stop one turn,
//! pause on failure, isolate other agents, and verify late completions,
//! duplicate sequences, cancellation timeout, and failed journal writes.

use crate::harness::{
    TestError, TestHarness, TestResult, cmd, command_kind, decode, full_caps, rich_catalog_entry,
    rich_scope, scope_with, submit_cmd, turn_event,
};
use machina_daemon::{
    agent_sessions::{QueueStatus, SessionLifecycle, SubmissionState, SupervisorConfig, TurnPhase},
    transport::HostChannel,
};
use machina_domain::session::SessionScope as Owner;
use machina_ipc_protocol::{Delivery, SessionError, SessionEvent, TurnRef, TurnUpdate};
use serde_json::json;
use std::time::Duration;

#[tokio::test(flavor = "current_thread")]
async fn ac4_queues_follow_ups_promotes_on_end_turn_and_pauses_on_failure() -> TestResult<()> {
    let entry = rich_catalog_entry()?;
    let scope = rich_scope("a1")?;
    let conv = Owner::from(&scope).conversation;
    let h = TestHarness::new(SupervisorConfig::for_host(scope.host.clone()), vec![entry]);
    h.start_ready(
        &scope,
        full_caps(),
        json!({ "modelId": "local", "effort": "low" }),
    )
    .await?;

    h.service
        .submit(submit_cmd(&scope, "t1", "s1", "send", "First")?)
        .await?;
    h.service
        .submit(submit_cmd(&scope, "t2", "s2", "queue", "Second")?)
        .await?;
    h.service
        .submit(submit_cmd(&scope, "t3", "s3", "queue", "Third")?)
        .await?;
    let q_ev = h.service.next(&scope, 1).await?;
    assert!(matches!(
        q_ev.event,
        SessionEvent::Turn {
            update: TurnUpdate::Delivery {
                state: Delivery::Queued
            },
            ..
        }
    ));
    assert_eq!(
        h.service
            .session_snapshot(&conv)
            .ok_or_else(|| TestError::msg("missing snapshot"))?
            .queue_len,
        2
    );

    // Completing t1 with EndTurn automatically promotes t2 (persisted before dispatch).
    h.driver.push_event(
        scope.clone(),
        turn_event(
            "t1",
            "s1",
            json!({ "kind": "completed", "reason": "endTurn" }),
        )?,
    )?;
    let _c1 = h.service.next(&scope, 3).await?;
    assert_eq!(
        h.service
            .session_snapshot(&conv)
            .ok_or_else(|| TestError::msg("missing snapshot"))?
            .queue_len,
        1
    );
    let submit_count = h
        .driver
        .calls()?
        .iter()
        .filter(|f| command_kind(&f.command) == "submit")
        .count();
    assert_eq!(submit_count, 2);

    // Failing t2 pauses the queue so t3 stays queued until explicit resume_queue.
    h.driver.push_event(
        scope.clone(),
        turn_event(
            "t2",
            "s2",
            json!({ "kind": "failed", "error": "interrupted" }),
        )?,
    )?;
    let _f2 = h.service.next(&scope, 4).await?;
    let paused = h
        .service
        .session_snapshot(&conv)
        .ok_or_else(|| TestError::msg("missing snapshot"))?;
    assert_eq!(paused.queue_status, QueueStatus::Paused);
    assert_eq!(paused.queue_len, 1);

    let promoted = h.service.resume_queue(&scope).await?;
    let t3: TurnRef = decode(json!({ "turnId": "t3", "submissionId": "s3" }))?;
    assert_eq!(promoted, Some(t3));
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
async fn ac4_steer_requires_capability_running_turn_and_unique_submission() -> TestResult<()> {
    let entry = rich_catalog_entry()?;
    let scope = rich_scope("a1")?;
    let mut no_steer = full_caps();
    no_steer.steer = false;

    let h_no = TestHarness::new(
        SupervisorConfig::for_host(scope.host.clone()),
        vec![entry.clone()],
    );
    h_no.start_ready(
        &scope,
        no_steer,
        json!({ "modelId": "local", "effort": "low" }),
    )
    .await?;
    h_no.service
        .submit(submit_cmd(&scope, "t1", "s1", "send", "Run")?)
        .await?;
    h_no.driver.push_event(
        scope.clone(),
        turn_event(
            "t1",
            "s1",
            json!({ "kind": "delivery", "state": "acknowledged" }),
        )?,
    )?;
    let _ack = h_no.service.next(&scope, 1).await?;
    assert_eq!(
        h_no.service
            .submit(submit_cmd(&scope, "t1", "s2", "steer", "Focus")?)
            .await,
        Err(SessionError::Unsupported)
    );

    let h = TestHarness::new(SupervisorConfig::for_host(scope.host.clone()), vec![entry]);
    h.start_ready(
        &scope,
        full_caps(),
        json!({ "modelId": "local", "effort": "low" }),
    )
    .await?;
    h.service
        .submit(submit_cmd(&scope, "t1", "s1", "send", "Run")?)
        .await?;
    // Steering before ack (AwaitingAck) is stale.
    assert_eq!(
        h.service
            .submit(submit_cmd(&scope, "t1", "s2", "steer", "Too early")?)
            .await,
        Err(SessionError::Stale)
    );
    h.driver.push_event(
        scope.clone(),
        turn_event(
            "t1",
            "s1",
            json!({ "kind": "delivery", "state": "acknowledged" }),
        )?,
    )?;
    let _ack = h.service.next(&scope, 1).await?;
    h.service
        .submit(submit_cmd(&scope, "t1", "s2", "steer", "Focus")?)
        .await?;
    // Duplicate steering submission is refused.
    assert_eq!(
        h.service
            .submit(submit_cmd(&scope, "t1", "s2", "steer", "Focus")?)
            .await,
        Err(SessionError::Conflict)
    );
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
async fn ac4_cancels_one_session_and_times_out_without_disrupting_peer() -> TestResult<()> {
    let entry = rich_catalog_entry()?;
    let s1 = scope_with("alpha", 7, "a1")?;
    let s2 = scope_with("beta", 7, "b1")?;
    let conv1 = Owner::from(&s1).conversation;
    let conv2 = Owner::from(&s2).conversation;

    let mut cfg = SupervisorConfig::for_host(s1.host.clone());
    cfg.cancel_timeout = Duration::from_secs(5);
    let h = TestHarness::new(cfg, vec![entry]);
    h.start_ready(
        &s1,
        full_caps(),
        json!({ "modelId": "local", "effort": "low" }),
    )
    .await?;
    h.start_ready(
        &s2,
        full_caps(),
        json!({ "modelId": "local", "effort": "low" }),
    )
    .await?;
    h.service
        .submit(submit_cmd(&s1, "t1", "s1", "send", "Slow task")?)
        .await?;
    h.service
        .submit(submit_cmd(&s2, "t2", "s2", "send", "Healthy task")?)
        .await?;

    // Request cancellation with an active permission on alpha.
    h.driver.push_event(
        s1.clone(),
        turn_event(
            "t1",
            "s1",
            json!({ "kind": "permissionRequested", "requestId": "r1", "toolCallId": "tool1", "action": "exec", "target": "x" }),
        )?,
    )?;
    let _p1 = h.service.next(&s1, 1).await?;
    h.service
        .submit(cmd(
            &s1,
            json!({ "kind": "stop", "turn": { "turnId": "t1", "submissionId": "s1" } }),
        )?)
        .await?;

    // Before deadline: alpha is still Cancelling.
    h.clock.advance(Duration::from_secs(4))?;
    assert!(h.service.check_timeouts().await?.is_empty());
    assert_eq!(
        h.service
            .session_snapshot(&conv1)
            .ok_or_else(|| TestError::msg("missing alpha snapshot"))?
            .turn_phase,
        TurnPhase::Cancelling
    );

    // At deadline: alpha times out, retires lease, settles r1, ignores late completion.
    h.clock.advance(Duration::from_secs(1))?;
    let actions = h.service.check_timeouts().await?;
    assert_eq!(actions.len(), 1);
    assert_eq!(actions[0].conversation, conv1);
    assert_eq!(actions[0].expired_requests.len(), 1);
    assert_eq!(
        h.service
            .session_snapshot(&conv1)
            .ok_or_else(|| TestError::msg("missing alpha snapshot"))?
            .lifecycle,
        SessionLifecycle::Disconnected
    );
    assert_eq!(h.journal.active_owner(&conv1)?, None);

    // Late completion on alpha is dropped; beta continues undisturbed.
    h.driver.push_event(
        s1,
        turn_event(
            "t1",
            "s1",
            json!({ "kind": "completed", "reason": "endTurn" }),
        )?,
    )?;
    h.driver.push_event(
        s2.clone(),
        turn_event(
            "t2",
            "s2",
            json!({ "kind": "text", "delta": "still running" }),
        )?,
    )?;
    let beta_ev = h.service.next(&s2, 1).await?;
    assert!(matches!(
        beta_ev.event,
        SessionEvent::Turn { update: TurnUpdate::Text { delta }, .. } if delta == "still running"
    ));
    assert_eq!(
        h.service
            .session_snapshot(&conv2)
            .ok_or_else(|| TestError::msg("missing beta snapshot"))?
            .lifecycle,
        SessionLifecycle::Ready
    );
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
async fn ac4_rejects_duplicate_and_gap_sequences_and_isolates_journal_failures() -> TestResult<()> {
    let entry = rich_catalog_entry()?;
    let s1 = scope_with("alpha", 7, "a1")?;
    let s2 = scope_with("beta", 7, "b1")?;
    let conv1 = Owner::from(&s1).conversation;
    let conv2 = Owner::from(&s2).conversation;
    let mut cfg = SupervisorConfig::for_host(s1.host.clone());
    cfg.max_live_buffer = 2;
    let h = TestHarness::new(cfg, vec![entry]);
    h.start_ready(
        &s1,
        full_caps(),
        json!({ "modelId": "local", "effort": "low" }),
    )
    .await?;
    h.start_ready(
        &s2,
        full_caps(),
        json!({ "modelId": "local", "effort": "low" }),
    )
    .await?;

    // Duplicate cursor (< delivered_cursor) -> Stale; gap cursor (> next_sequence) -> Interrupted.
    assert_eq!(
        h.service.next(&s1, 0).await.err(),
        Some(SessionError::Stale)
    );
    assert_eq!(
        h.service.next(&s1, 9).await.err(),
        Some(SessionError::Interrupted)
    );

    // Failed Intent journal write on alpha never dispatches and unlocks retry.
    h.journal.fail_next_intent(SessionError::Unavailable)?;
    assert_eq!(
        h.service
            .submit(submit_cmd(&s1, "t1", "s1", "send", "Blocked intent")?)
            .await,
        Err(SessionError::Unavailable)
    );
    let t1: TurnRef = decode(json!({ "turnId": "t1", "submissionId": "s1" }))?;
    let snap = h
        .service
        .session_snapshot(&conv1)
        .ok_or_else(|| TestError::msg("missing snapshot"))?;
    assert!(snap.can_retry(&t1));
    assert_eq!(snap.submission_state(&t1), Some(SubmissionState::NotSent));
    assert_eq!(
        h.driver
            .calls()?
            .iter()
            .filter(|f| command_kind(&f.command) == "submit")
            .count(),
        0
    );

    // Submit active turns on alpha and beta before testing event journal isolation.
    h.service
        .submit(submit_cmd(&s1, "t1", "s1", "send", "Alpha work")?)
        .await?;
    h.service
        .submit(submit_cmd(&s2, "t2", "s2", "send", "Beta work")?)
        .await?;

    // Failed Event journal write on beta affects only beta; alpha progresses.
    h.journal.block_conversation(conv2, true)?;
    h.driver.push_event(
        s2.clone(),
        turn_event("t2", "s2", json!({ "kind": "text", "delta": "lost" }))?,
    )?;
    h.driver.push_event(
        s1.clone(),
        turn_event("t1", "s1", json!({ "kind": "text", "delta": "ok" }))?,
    )?;
    let alpha_ev = h.service.next(&s1, 1).await?;
    assert!(matches!(
        alpha_ev.event,
        SessionEvent::Turn { update: TurnUpdate::Text { delta }, .. } if delta == "ok"
    ));
    assert_eq!(
        h.service.next(&s2, 1).await.err(),
        Some(SessionError::Unavailable)
    );

    // Buffer overflow eviction requests resync (Interrupted):
    // Keep delivered_cursor at 2 while queueing three follow-ups (frames 3, 4, 5).
    h.service
        .submit(submit_cmd(&s1, "t2", "s2", "queue", "Q2")?)
        .await?;
    h.service
        .submit(submit_cmd(&s1, "t3", "s3", "queue", "Q3")?)
        .await?;
    h.service
        .submit(submit_cmd(&s1, "t4", "s4", "queue", "Q4")?)
        .await?;
    assert_eq!(
        h.service.next(&s1, 2).await.err(),
        Some(SessionError::Interrupted)
    );
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
async fn ac4_intent_failure_rollback_preserves_pending_and_running_turn() -> TestResult<()> {
    let entry = rich_catalog_entry()?;
    let scope = rich_scope("a1")?;
    let conv = Owner::from(&scope).conversation;
    let h = TestHarness::new(SupervisorConfig::for_host(scope.host.clone()), vec![entry]);
    h.start_ready(
        &scope,
        full_caps(),
        json!({ "modelId": "local", "effort": "low" }),
    )
    .await?;
    h.service
        .submit(submit_cmd(&scope, "t1", "s1", "send", "Work")?)
        .await?;
    h.driver.push_event(
        scope.clone(),
        turn_event(
            "t1",
            "s1",
            json!({ "kind": "permissionRequested", "requestId": "r1", "toolCallId": "tool1", "action": "edit", "target": "f.rs" }),
        )?,
    )?;
    let _p = h.service.next(&scope, 1).await?;

    // Failed Permission intent rolls back pending request cleanly (0 driver calls).
    h.journal.fail_next_intent(SessionError::Unavailable)?;
    let perm = cmd(
        &scope,
        json!({ "kind": "permission", "turn": { "turnId": "t1", "submissionId": "s1" }, "requestId": "r1", "decision": "allowOnce" }),
    )?;
    assert_eq!(h.service.submit(perm).await, Err(SessionError::Unavailable));
    assert!(
        h.service
            .session_snapshot(&conv)
            .ok_or_else(|| TestError::msg("missing snapshot"))?
            .pending_request_id
            .is_some()
    );

    // Failed Stop intent rolls back turn phase to Running and preserves pending request.
    h.journal.fail_next_intent(SessionError::Unavailable)?;
    let stop = cmd(
        &scope,
        json!({ "kind": "stop", "turn": { "turnId": "t1", "submissionId": "s1" } }),
    )?;
    assert_eq!(h.service.submit(stop).await, Err(SessionError::Unavailable));
    let snap = h
        .service
        .session_snapshot(&conv)
        .ok_or_else(|| TestError::msg("missing snapshot"))?;
    assert_eq!(snap.turn_phase, TurnPhase::Running);
    assert!(snap.pending_request_id.is_some());
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
async fn ac4_queue_cancel_race_and_same_attempt_late_completion_are_safe() -> TestResult<()> {
    let entry = rich_catalog_entry()?;
    let scope = rich_scope("a1")?;
    let conv = Owner::from(&scope).conversation;
    let h = TestHarness::new(SupervisorConfig::for_host(scope.host.clone()), vec![entry]);
    h.start_ready(
        &scope,
        full_caps(),
        json!({ "modelId": "local", "effort": "low" }),
    )
    .await?;
    h.service
        .submit(submit_cmd(&scope, "t1", "s1", "send", "Work")?)
        .await?;
    h.driver.push_event(
        scope.clone(),
        turn_event(
            "t1",
            "s1",
            json!({ "kind": "permissionRequested", "requestId": "r1", "toolCallId": "tool1", "action": "edit", "target": "f.rs" }),
        )?,
    )?;
    let _p = h.service.next(&scope, 1).await?;

    let stop = cmd(
        &scope,
        json!({ "kind": "stop", "turn": { "turnId": "t1", "submissionId": "s1" } }),
    )?;
    let q2 = submit_cmd(&scope, "t2", "s2", "queue", "Follow-up 2")?;
    let q3 = submit_cmd(&scope, "t3", "s3", "queue", "Follow-up 3")?;
    let (rq2, rstop, rq3) = tokio::join!(
        h.service.submit(q2),
        h.service.submit(stop),
        h.service.submit(q3),
    );
    rq2?;
    rstop?;
    rq3?;
    h.driver.push_event(
        scope.clone(),
        turn_event(
            "t1",
            "s1",
            json!({ "kind": "completed", "reason": "cancelled" }),
        )?,
    )?;
    let _settled = h.service.next(&scope, 4).await?;
    let _cancelled = h.service.next(&scope, 5).await?;
    let after_cancel = h
        .service
        .session_snapshot(&conv)
        .ok_or_else(|| TestError::msg("missing snapshot"))?;
    assert_eq!(after_cancel.queue_status, QueueStatus::Paused);
    assert_eq!(after_cancel.queue_len, 2);
    assert_eq!(after_cancel.last_sequence, 6);

    // Late completion for the already-cancelled turn on the same attempt is
    // dropped before journaling or advancing last_sequence.
    let journal_len_before = h.journal.records()?.len();
    h.driver.push_event(
        scope.clone(),
        turn_event(
            "t1",
            "s1",
            json!({ "kind": "completed", "reason": "endTurn" }),
        )?,
    )?;
    assert_eq!(
        h.service.next(&scope, 6).await.err(),
        Some(SessionError::Interrupted)
    );
    assert_eq!(h.journal.records()?.len(), journal_len_before);
    assert_eq!(
        h.service
            .session_snapshot(&conv)
            .ok_or_else(|| TestError::msg("missing snapshot after late completion"))?
            .last_sequence,
        6
    );
    assert_eq!(
        h.driver
            .calls()?
            .iter()
            .filter(|f| command_kind(&f.command) == "submit")
            .count(),
        1
    );
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
async fn ac4_failed_promotion_intent_rolls_back_queued_item_and_pauses() -> TestResult<()> {
    let entry = rich_catalog_entry()?;
    let scope = rich_scope("a1")?;
    let conv = Owner::from(&scope).conversation;
    let t2: TurnRef = decode(json!({ "turnId": "t2", "submissionId": "s2" }))?;
    let h = TestHarness::new(SupervisorConfig::for_host(scope.host.clone()), vec![entry]);
    h.start_ready(
        &scope,
        full_caps(),
        json!({ "modelId": "local", "effort": "low" }),
    )
    .await?;
    h.service
        .submit(submit_cmd(&scope, "t1", "s1", "send", "First")?)
        .await?;
    h.service
        .submit(submit_cmd(&scope, "t2", "s2", "queue", "Second")?)
        .await?;
    let _q = h.service.next(&scope, 1).await?;

    h.journal.fail_next_intent(SessionError::Unavailable)?;
    h.driver.push_event(
        scope.clone(),
        turn_event(
            "t1",
            "s1",
            json!({ "kind": "completed", "reason": "endTurn" }),
        )?,
    )?;
    assert_eq!(
        h.service.next(&scope, 2).await.err(),
        Some(SessionError::Unavailable)
    );
    let snap = h
        .service
        .session_snapshot(&conv)
        .ok_or_else(|| TestError::msg("missing snapshot"))?;
    assert_eq!(snap.queue_len, 1);
    assert_eq!(snap.queue_status, QueueStatus::Paused);
    assert_eq!(snap.submission_state(&t2), Some(SubmissionState::Queued));
    assert_eq!(h.service.resume_queue(&scope).await?, Some(t2));
    assert_eq!(
        h.driver
            .calls()?
            .iter()
            .filter(|f| command_kind(&f.command) == "submit")
            .count(),
        2
    );
    Ok(())
}
