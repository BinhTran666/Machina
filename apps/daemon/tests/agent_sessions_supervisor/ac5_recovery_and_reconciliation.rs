//! AC5 — Recover from all documented submission boundaries, reconcile only with
//! affirmative evidence, distinguish host loss from desktop loss, prove a new
//! client cannot revive an old approval, and replay scripted failure fixtures.

use crate::harness::{
    TestError, TestHarness, TestResult, cmd, decode, full_caps, rich_catalog_entry, rich_scope,
    scope_with, submit_cmd, turn_event,
};
use machina_daemon::{
    agent_sessions::{
        ClientAttachment, ReconciliationEvidence, RecoveredTurnOutcome, SessionLifecycle,
        SupervisorConfig, TurnPhase, recover_conversation,
    },
    session_journal::JournalRecord,
    transport::HostChannel,
};
use machina_domain::session::SessionScope as Owner;
use machina_ipc_protocol::{
    CommandFrame, Delivery, EventFrame, SessionError, SessionEvent, StopReason, TurnRef,
};
use serde_json::{Value, json};

const FAILURE_FIXTURES: &str = include_str!("../fixtures/agent_sessions_failures.json");

#[tokio::test(flavor = "current_thread")]
async fn ac5_recovers_all_submission_boundaries_and_deduplicates_events() -> TestResult<()> {
    let raw: Value = serde_json::from_str(FAILURE_FIXTURES)?;
    let cases = raw["boundaries"]
        .as_array()
        .ok_or_else(|| TestError::msg("missing boundaries array"))?;

    for case in cases {
        let name = case["name"]
            .as_str()
            .ok_or_else(|| TestError::msg("missing case name"))?;
        let scope: machina_ipc_protocol::SessionScope = decode(case["scope"].clone())?;
        let conv = Owner::from(&scope).conversation;
        let mut records = Vec::new();
        for item in case["records"]
            .as_array()
            .ok_or_else(|| TestError::msg("missing records array"))?
        {
            let kind = item["record"]
                .as_str()
                .ok_or_else(|| TestError::msg("missing record kind"))?;
            if kind == "intent" {
                let frame: CommandFrame = decode(item["frame"].clone())?;
                records.push(JournalRecord::Intent(frame));
            } else {
                let frame: EventFrame = decode(item["frame"].clone())?;
                records.push(JournalRecord::Event(frame));
            }
        }
        let recovered = recover_conversation(&conv, &records);
        let expected_outcome = case["expectedOutcome"]
            .as_str()
            .ok_or_else(|| TestError::msg("missing expectedOutcome"))?;
        let expected_retry = case["expectedCanRetry"]
            .as_bool()
            .ok_or_else(|| TestError::msg("missing expectedCanRetry"))?;
        let expected_draft = case["expectedDraft"]
            .as_str()
            .ok_or_else(|| TestError::msg("missing expectedDraft"))?;
        let expected_expired = case["expectedExpiredCount"]
            .as_u64()
            .ok_or_else(|| TestError::msg("missing expectedExpiredCount"))?;

        assert_eq!(recovered.draft, expected_draft, "case {name}");
        assert_eq!(
            recovered.expired_requests.len() as u64,
            expected_expired,
            "case {name}"
        );
        if let Some(turn_val) = case.get("turn") {
            let turn_ref: TurnRef = decode(turn_val.clone())?;
            assert_eq!(
                recovered.can_retry(&turn_ref),
                expected_retry,
                "case {name}"
            );
            let found = recovered
                .turns
                .iter()
                .find(|t| t.turn == turn_ref)
                .ok_or_else(|| TestError::msg(format!("missing turn in case {name}")))?;
            let actual_label = match found.outcome {
                RecoveredTurnOutcome::Queued => "queued",
                RecoveredTurnOutcome::NotSent => "notSent",
                RecoveredTurnOutcome::Unconfirmed => "unconfirmed",
                RecoveredTurnOutcome::InterruptedAfterAck => "interruptedAfterAck",
                RecoveredTurnOutcome::Completed(StopReason::EndTurn) => "completed",
                RecoveredTurnOutcome::Completed(_) => "completedOther",
                RecoveredTurnOutcome::Failed(_) => "failed",
            };
            assert_eq!(actual_label, expected_outcome, "case {name}");
        }
        if let Some(expected_history) = case.get("expectedHistoryLen").and_then(Value::as_u64) {
            assert_eq!(
                recovered.history.len() as u64,
                expected_history,
                "case {name}"
            );
        }
    }
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
async fn ac5_distinguishes_desktop_loss_from_host_loss_and_blocks_old_approval() -> TestResult<()> {
    let entry = rich_catalog_entry()?;
    let a1 = rich_scope("a1")?;
    let a2 = rich_scope("a2")?;
    let owner_a1 = Owner::from(&a1);
    let conv = owner_a1.conversation.clone();

    let h = TestHarness::new(
        SupervisorConfig::for_host(a1.host.clone()),
        vec![entry.clone()],
    );
    h.start_ready(
        &a1,
        full_caps(),
        json!({ "modelId": "local", "effort": "low" }),
    )
    .await?;
    h.service
        .submit(cmd(&a1, json!({ "kind": "saveDraft", "text": "Keep me" }))?)
        .await?;
    h.service
        .submit(submit_cmd(&a1, "t1", "s1", "send", "Run work")?)
        .await?;
    h.driver.push_event(
        a1.clone(),
        turn_event(
            "t1",
            "s1",
            json!({ "kind": "permissionRequested", "requestId": "r1", "toolCallId": "tool1", "action": "edit", "target": "f.rs" }),
        )?,
    )?;
    let _p = h.service.next(&a1, 1).await?;

    // Desktop loss keeps host session Ready, turn Running, and writer lease held.
    let d_report = h.service.disconnect_desktop(&conv).await?;
    assert_eq!(d_report.invalidated_requests.len(), 1);
    let snap_detached = h
        .service
        .session_snapshot(&conv)
        .ok_or_else(|| TestError::msg("missing detached snapshot"))?;
    assert_eq!(snap_detached.lifecycle, SessionLifecycle::Ready);
    assert_eq!(snap_detached.client_attachment, ClientAttachment::Detached);
    assert_eq!(snap_detached.turn_phase, TurnPhase::Running);
    assert_eq!(h.journal.active_owner(&conv)?, Some(owner_a1));

    // Reattach new desktop client a2: 0 extra driver calls, draft preserved, r1 unrevivable.
    let calls_before = h.driver.calls()?.len();
    let reattach = h.service.reattach_desktop(a2.clone()).await?;
    assert_eq!(reattach.draft, "Keep me");
    assert_eq!(reattach.expired_requests.len(), 1);
    assert_eq!(h.driver.calls()?.len(), calls_before);
    for target in [&a1, &a2] {
        let revive = cmd(
            target,
            json!({ "kind": "permission", "turn": { "turnId": "t1", "submissionId": "s1" }, "requestId": "r1", "decision": "allowOnce" }),
        )?;
        assert_eq!(h.service.submit(revive).await, Err(SessionError::Stale));
    }

    // Host loss disconnects session, releases lease, and keeps unrelated host isolated.
    let other_host_scope = scope_with("other", 7, "w1")?;
    let mut win_scope = other_host_scope;
    win_scope.host = decode(json!({ "kind": "windows" }))?;
    let mut win_entry = entry;
    win_entry.provider_id = win_scope.provider_id.clone();
    let h_win = TestHarness::new(
        SupervisorConfig::for_host(win_scope.host.clone()),
        vec![win_entry],
    );
    h_win
        .start_ready(
            &win_scope,
            full_caps(),
            json!({ "modelId": "local", "effort": "low" }),
        )
        .await?;

    let host_report = h.service.disconnect_host().await?;
    assert_eq!(host_report.disconnected.len(), 1);
    assert_eq!(h.journal.active_owner(&conv)?, None);
    assert_eq!(
        h_win
            .service
            .session_snapshot(&Owner::from(&win_scope).conversation)
            .ok_or_else(|| TestError::msg("missing windows snapshot"))?
            .lifecycle,
        SessionLifecycle::Ready
    );
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
async fn ac5_reconcile_confirmed_delivered_and_new_client_cannot_revive_old_approval()
-> TestResult<()> {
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

    // Seed an unconfirmed submission and an expired approval via journal failure/disconnect.
    h.driver.fail_next_dispatch(SessionError::Interrupted)?;
    let _err = h
        .service
        .submit(submit_cmd(&a1, "t1", "s1", "send", "Ambiguous")?)
        .await;
    let _disc = h.service.disconnect_host().await?;

    let rec = h.service.recover_session(a2.clone()).await?;
    assert!(!rec.recovered.can_retry(&turn_ref));
    let delivered = h
        .service
        .reconcile_submission(&a2, &turn_ref, ReconciliationEvidence::ConfirmedDelivered)
        .await?;
    assert_eq!(delivered, Delivery::Acknowledged);
    // ConfirmedDelivered must still block duplicate submission.
    assert_eq!(
        h.service
            .submit(submit_cmd(&a2, "t1", "s1", "send", "Ambiguous")?)
            .await,
        Err(SessionError::Conflict)
    );

    // Seed a historical permissionRequested frame and prove a2 cannot answer it.
    let stale_req: EventFrame = decode(json!({
        "protocolVersion": 1,
        "scope": a1,
        "sequence": 9,
        "event": {
            "kind": "turn",
            "turn": { "turnId": "t9", "submissionId": "s9" },
            "update": {
                "kind": "permissionRequested",
                "requestId": "old-r",
                "toolCallId": "tool9",
                "action": "delete",
                "target": "db"
            }
        }
    }))?;
    h.journal.seed_record(JournalRecord::Event(stale_req))?;
    let _d = h.service.disconnect_host().await?;
    let rec2 = h.service.recover_session(a2.clone()).await?;
    assert!(
        rec2.recovered
            .expired_requests
            .iter()
            .any(|id| id.0.as_str() == "old-r")
    );
    let old_reply = cmd(
        &a2,
        json!({ "kind": "permission", "turn": { "turnId": "t9", "submissionId": "s9" }, "requestId": "old-r", "decision": "allowOnce" }),
    )?;
    assert_eq!(h.service.submit(old_reply).await, Err(SessionError::Stale));
    let _ev_unused: SessionEvent = turn_event("t9", "s9", json!({ "kind": "text", "delta": "" }))?;
    Ok(())
}
