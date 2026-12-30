//! AC3 — Route each permission or structured question to its current request
//! once. Verify allow-once, deny, dismiss, cancel, duplicate, stale, wrong-host,
//! and turn-close settlement, plus full compatibility trace replay.

use crate::harness::{
    TestError, TestHarness, TestResult, cmd, decode, full_caps, load_compat_trace,
    rich_catalog_entry, rich_scope, submit_cmd, turn_event,
};
use machina_daemon::{
    agent_sessions::{SupervisorConfig, TurnPhase},
    transport::HostChannel,
};
use machina_domain::session::SessionScope as Owner;
use machina_ipc_protocol::{
    Capabilities, CatalogReply, PermissionDecision, SessionCommand, SessionError, SessionEvent,
    StopReason, TurnUpdate,
};
use serde_json::{Value, json};

fn perm_cmd(
    scope: &machina_ipc_protocol::SessionScope,
    req_id: &str,
    decision: &str,
) -> TestResult<machina_ipc_protocol::CommandFrame> {
    cmd(
        scope,
        json!({
            "kind": "permission",
            "turn": { "turnId": "t1", "submissionId": "s1" },
            "requestId": req_id,
            "decision": decision
        }),
    )
}

#[tokio::test(flavor = "current_thread")]
async fn ac3_permission_and_input_route_once_and_reject_stale_and_concurrent_duplicates()
-> TestResult<()> {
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
        .submit(submit_cmd(&scope, "t1", "s1", "send", "Edit note")?)
        .await?;
    h.driver.push_event(
        scope.clone(),
        turn_event(
            "t1",
            "s1",
            json!({ "kind": "permissionRequested", "requestId": "r1", "toolCallId": "tool1", "action": "edit", "target": "note.txt" }),
        )?,
    )?;
    let _req = h.service.next(&scope, 1).await?;

    let bad_input = cmd(
        &scope,
        json!({ "kind": "input", "turn": { "turnId": "t1", "submissionId": "s1" }, "requestId": "r1", "answer": "ok" }),
    )?;
    assert_eq!(h.service.submit(bad_input).await, Err(SessionError::Stale));
    assert_eq!(
        h.service.submit(perm_cmd(&scope, "r2", "allowOnce")?).await,
        Err(SessionError::Stale)
    );
    let mut wrong_host = scope.clone();
    wrong_host.host = decode(json!({ "kind": "windows" }))?;
    assert_eq!(
        h.service
            .submit(perm_cmd(&wrong_host, "r1", "allowOnce")?)
            .await,
        Err(SessionError::Stale)
    );
    let mut stale_attempt = scope.clone();
    stale_attempt.attempt_id = decode(json!("old"))?;
    assert_eq!(
        h.service
            .submit(perm_cmd(&stale_attempt, "r1", "allowOnce")?)
            .await,
        Err(SessionError::Stale)
    );

    let (res_a, res_b) = tokio::join!(
        h.service.submit(perm_cmd(&scope, "r1", "allowOnce")?),
        h.service.submit(perm_cmd(&scope, "r1", "deny")?),
    );
    assert_eq!(
        (
            usize::from(res_a.is_ok()) + usize::from(res_b.is_ok()),
            usize::from(res_a == Err(SessionError::Stale))
                + usize::from(res_b == Err(SessionError::Stale))
        ),
        (1, 1)
    );
    assert_eq!(
        h.service.submit(perm_cmd(&scope, "r1", "dismiss")?).await,
        Err(SessionError::Stale)
    );
    assert_eq!(
        h.driver
            .calls()?
            .iter()
            .filter(|f| matches!(f.command, SessionCommand::Permission { .. }))
            .count(),
        1
    );

    h.driver.push_event(
        scope.clone(),
        turn_event(
            "t1",
            "s1",
            json!({ "kind": "inputRequested", "requestId": "r-in", "prompt": "Size?", "choices": ["S", "L"] }),
        )?,
    )?;
    let _in_req = h.service.next(&scope, 2).await?;
    let blank = cmd(
        &scope,
        json!({ "kind": "input", "turn": { "turnId": "t1", "submissionId": "s1" }, "requestId": "r-in", "answer": "   " }),
    )?;
    assert_eq!(h.service.submit(blank).await, Err(SessionError::Invalid));
    let valid_in = cmd(
        &scope,
        json!({ "kind": "input", "turn": { "turnId": "t1", "submissionId": "s1" }, "requestId": "r-in", "answer": "S" }),
    )?;
    h.service.submit(valid_in).await?;
    assert_eq!(
        h.service
            .session_snapshot(&conv)
            .ok_or_else(|| TestError::msg("missing snapshot"))?
            .pending_request_id,
        None
    );
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
async fn ac3_turn_close_settles_unanswered_permission() -> TestResult<()> {
    let entry = rich_catalog_entry()?;
    let scope = rich_scope("a1")?;
    let h = TestHarness::new(SupervisorConfig::for_host(scope.host.clone()), vec![entry]);
    h.start_ready(
        &scope,
        full_caps(),
        json!({ "modelId": "local", "effort": "low" }),
    )
    .await?;
    h.service
        .submit(submit_cmd(&scope, "t1", "s1", "send", "Run step")?)
        .await?;
    h.driver.push_event(
        scope.clone(),
        turn_event(
            "t1",
            "s1",
            json!({ "kind": "permissionRequested", "requestId": "r1", "toolCallId": "tool1", "action": "exec", "target": "cmd" }),
        )?,
    )?;
    let _r1 = h.service.next(&scope, 1).await?;
    h.driver.push_event(
        scope.clone(),
        turn_event(
            "t1",
            "s1",
            json!({ "kind": "completed", "reason": "endTurn" }),
        )?,
    )?;
    let settled = h.service.next(&scope, 2).await?;
    assert!(matches!(
        settled.event,
        SessionEvent::Turn {
            update: TurnUpdate::PermissionResolved {
                decision: PermissionDecision::Dismiss,
                ..
            },
            ..
        }
    ));
    let completed = h.service.next(&scope, 3).await?;
    assert!(matches!(
        completed.event,
        SessionEvent::Turn {
            update: TurnUpdate::Completed {
                reason: StopReason::EndTurn
            },
            ..
        }
    ));
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
async fn ac3_cancel_immediately_invalidates_and_settles_unanswered_input() -> TestResult<()> {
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
        .submit(submit_cmd(&scope, "t2", "s2", "send", "Ask user")?)
        .await?;
    h.driver.push_event(
        scope.clone(),
        turn_event(
            "t2",
            "s2",
            json!({ "kind": "inputRequested", "requestId": "r2", "prompt": "Proceed?", "choices": ["y", "n"] }),
        )?,
    )?;
    let _r2 = h.service.next(&scope, 1).await?;
    h.service
        .submit(cmd(
            &scope,
            json!({ "kind": "stop", "turn": { "turnId": "t2", "submissionId": "s2" } }),
        )?)
        .await?;
    assert_eq!(
        h.service
            .session_snapshot(&conv)
            .ok_or_else(|| TestError::msg("missing snapshot"))?
            .turn_phase,
        TurnPhase::Cancelling
    );
    let late_answer = cmd(
        &scope,
        json!({ "kind": "input", "turn": { "turnId": "t2", "submissionId": "s2" }, "requestId": "r2", "answer": "y" }),
    )?;
    assert_eq!(
        h.service.submit(late_answer).await,
        Err(SessionError::Stale)
    );
    h.driver.push_event(
        scope.clone(),
        turn_event(
            "t2",
            "s2",
            json!({ "kind": "completed", "reason": "cancelled" }),
        )?,
    )?;
    let settled_in = h.service.next(&scope, 2).await?;
    assert!(matches!(
        settled_in.event,
        SessionEvent::Turn {
            update: TurnUpdate::InputResolved { .. },
            ..
        }
    ));
    let cancelled = h.service.next(&scope, 3).await?;
    assert!(matches!(
        cancelled.event,
        SessionEvent::Turn {
            update: TurnUpdate::Completed {
                reason: StopReason::Cancelled
            },
            ..
        }
    ));
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
async fn ac3_replays_rich_and_minimal_compatibility_traces_through_supervisor() -> TestResult<()> {
    let trace = load_compat_trace()?;
    let catalog_reply: CatalogReply = decode(trace["catalog"].clone())?;
    let rich_entry = catalog_reply
        .entries
        .first()
        .cloned()
        .ok_or_else(|| TestError::msg("missing rich entry"))?;
    let rich_s: machina_ipc_protocol::SessionScope = decode(trace["rich"]["scope"].clone())?;
    let h = TestHarness::new(
        SupervisorConfig::for_host(rich_s.host.clone()),
        vec![rich_entry],
    );

    let mut after = 0;
    let mut text = String::new();
    for step in decode::<Vec<Value>>(trace["rich"]["steps"].clone())? {
        let frame = cmd(&rich_s, step["command"].clone())?;
        h.service.submit(frame).await?;
        for entry in decode::<Vec<Value>>(step["events"].clone())? {
            let event: SessionEvent = decode(entry["event"].clone())?;
            h.driver.push_event(rich_s.clone(), event)?;
            let out = h.service.next(&rich_s, after).await?;
            assert_eq!(out.sequence.0.get(), entry["sequence"]);
            after = out.sequence.0.get();
            if let SessionEvent::Turn {
                update: TurnUpdate::Text { delta },
                ..
            } = out.event
            {
                text.push_str(&delta);
            }
        }
    }
    assert_eq!(after, 15);
    assert_eq!(text, "Unchanged.Edit denied.");
    assert_eq!(h.journal.records()?.len(), 20);

    // Minimal trace narrows unknown capability flags to Capabilities::default().
    let min_s: machina_ipc_protocol::SessionScope = decode(trace["minimal"]["scope"].clone())?;
    let mut min_entry = rich_catalog_entry()?;
    min_entry.provider_id = min_s.provider_id.clone();
    min_entry.profile_id = min_s.profile_id;
    min_entry.capabilities = Capabilities::default();
    let min_h = TestHarness::new(
        SupervisorConfig::for_host(min_s.host.clone()),
        vec![min_entry],
    );
    let mut min_after = 0;
    for step in decode::<Vec<Value>>(trace["minimal"]["steps"].clone())? {
        min_h
            .service
            .submit(cmd(&min_s, step["command"].clone())?)
            .await?;
        for entry in decode::<Vec<Value>>(step["events"].clone())? {
            let event: SessionEvent = decode(entry["event"].clone())?;
            min_h.driver.push_event(min_s.clone(), event)?;
            let out = min_h.service.next(&min_s, min_after).await?;
            assert_eq!(out.sequence.0.get(), entry["sequence"]);
            min_after = out.sequence.0.get();
        }
    }
    assert_eq!(min_after, 3);
    assert_eq!(
        min_h
            .service
            .session_snapshot(&Owner::from(&min_s).conversation)
            .ok_or_else(|| TestError::msg("missing minimal snapshot"))?
            .effective_capabilities,
        Capabilities::default()
    );
    Ok(())
}
