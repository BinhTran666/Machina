//! AC1 — Disconnect after dispatch before acknowledgement, then reconnect twice.
//! Prove only one driver call occurred and no retry becomes available until
//! non-delivery is affirmatively established.

use crate::harness::{
    TestError, TestHarness, TestResult, cmd, command_kind, decode, full_caps, ready_event,
    rich_catalog_entry, rich_scope, submit_cmd,
};
use machina_daemon::{
    agent_sessions::{ReconciliationEvidence, SubmissionState, SupervisorConfig},
    transport::HostChannel,
};
use machina_domain::session::SessionScope as Owner;
use machina_ipc_protocol::{Delivery, SessionError, TurnRef};
use serde_json::json;

async fn reconnect_and_assert_retry_blocked(
    h: &TestHarness,
    scope: &machina_ipc_protocol::SessionScope,
    turn_ref: &TurnRef,
) -> TestResult<()> {
    let report = h.service.disconnect_host().await?;
    assert_eq!(report.unconfirmed_turns.len(), 1);
    let rec = h.service.recover_session(scope.clone()).await?;
    assert!(!rec.recovered.can_retry(turn_ref));
    assert_eq!(
        h.service
            .submit(submit_cmd(
                scope,
                "t1",
                "s1",
                "send",
                "Apply refactor safely"
            )?)
            .await,
        Err(SessionError::Conflict)
    );
    assert_eq!(
        h.service
            .submit(submit_cmd(
                scope,
                "t1",
                "s1-retry",
                "send",
                "Apply refactor safely"
            )?)
            .await,
        Err(SessionError::Conflict)
    );
    Ok(())
}

fn count_submit_calls(h: &TestHarness) -> TestResult<usize> {
    Ok(h.driver
        .calls()?
        .iter()
        .filter(|frame| command_kind(&frame.command) == "submit")
        .count())
}

#[tokio::test(flavor = "current_thread")]
async fn ac1_disconnect_after_dispatch_and_two_reconnects_emit_one_driver_call() -> TestResult<()> {
    let entry = rich_catalog_entry()?;
    let (a1, a2, a3, a4) = (
        rich_scope("a1")?,
        rich_scope("a2")?,
        rich_scope("a3")?,
        rich_scope("a4")?,
    );
    let conv = Owner::from(&a1).conversation;
    let h = TestHarness::new(SupervisorConfig::for_host(a1.host.clone()), vec![entry]);
    h.start_ready(
        &a1,
        full_caps(),
        json!({ "modelId": "local", "effort": "low" }),
    )
    .await?;

    let turn_ref: TurnRef = decode(json!({ "turnId": "t1", "submissionId": "s1" }))?;
    h.driver.fail_next_dispatch(SessionError::Interrupted)?;
    let err = h
        .service
        .submit(submit_cmd(
            &a1,
            "t1",
            "s1",
            "send",
            "Apply refactor safely",
        )?)
        .await;
    assert_eq!(err, Err(SessionError::Interrupted));

    reconnect_and_assert_retry_blocked(&h, &a2, &turn_ref).await?;
    reconnect_and_assert_retry_blocked(&h, &a3, &turn_ref).await?;

    let inconclusive = h
        .service
        .reconcile_submission(&a3, &turn_ref, ReconciliationEvidence::Inconclusive)
        .await?;
    assert_eq!(inconclusive, Delivery::Unconfirmed);
    let locked = h
        .service
        .session_snapshot(&conv)
        .ok_or_else(|| TestError::msg("missing snapshot after inconclusive reconcile"))?;
    assert!(!locked.can_retry(&turn_ref));
    assert_eq!(
        locked.submission_state(&turn_ref),
        Some(SubmissionState::Unconfirmed)
    );
    assert_eq!(count_submit_calls(&h)?, 1);

    let settled = h
        .service
        .reconcile_submission(
            &a3,
            &turn_ref,
            ReconciliationEvidence::ConfirmedNotDelivered,
        )
        .await?;
    assert_eq!(settled, Delivery::NotSent);
    let unlocked = h
        .service
        .session_snapshot(&conv)
        .ok_or_else(|| TestError::msg("missing snapshot after confirmed non-delivery"))?;
    assert!(unlocked.can_retry(&turn_ref));
    assert_eq!(
        unlocked.submission_state(&turn_ref),
        Some(SubmissionState::NotSent)
    );

    let _report_3 = h.service.disconnect_host().await?;
    h.service
        .submit(cmd(&a4, json!({ "kind": "resume", "after": 0 }))?)
        .await?;
    h.driver.push_event(
        a4.clone(),
        ready_event(
            serde_json::to_value(full_caps())?,
            json!({ "modelId": "local", "effort": "low" }),
        )?,
    )?;
    let _ready = h.service.next(&a4, 0).await?;
    h.service
        .submit(submit_cmd(
            &a4,
            "t1",
            "s1",
            "send",
            "Apply refactor safely",
        )?)
        .await?;
    assert_eq!(count_submit_calls(&h)?, 2);
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
async fn ac1_host_loss_while_awaiting_ack_locks_retry_until_non_delivery() -> TestResult<()> {
    let entry = rich_catalog_entry()?;
    let (a1, a2) = (rich_scope("a1")?, rich_scope("a2")?);
    let turn_ref: TurnRef = decode(json!({ "turnId": "t1", "submissionId": "s1" }))?;
    let h = TestHarness::new(SupervisorConfig::for_host(a1.host.clone()), vec![entry]);
    h.start_ready(
        &a1,
        full_caps(),
        json!({ "modelId": "local", "effort": "low" }),
    )
    .await?;

    // Driver accepts dispatch, no ack ever arrives before host disconnects.
    h.service
        .submit(submit_cmd(&a1, "t1", "s1", "send", "Write patch")?)
        .await?;
    let report = h.service.disconnect_host().await?;
    assert_eq!(report.unconfirmed_turns, vec![turn_ref.clone()]);

    let rec = h.service.recover_session(a2).await?;
    assert!(!rec.recovered.can_retry(&turn_ref));
    let submit_calls = h
        .driver
        .calls()?
        .iter()
        .filter(|frame| command_kind(&frame.command) == "submit")
        .count();
    assert_eq!(submit_calls, 1);
    Ok(())
}
