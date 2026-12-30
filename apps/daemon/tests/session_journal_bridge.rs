//! Integration tests for the daemon `SqliteSessionJournal` bridge and client reconstruction.

use machina_daemon::session_journal::{
    JournalOffset, JournalRecord, RecoverableJournal, SessionJournal, SqliteSessionJournal,
    reconstruct_conversation,
};
use machina_domain::session::{ExecutionHost as DomainExecutionHost, SessionScope as Owner};
use machina_ipc_protocol::{CommandFrame, EventFrame, SessionCommand, SessionError, SessionScope};
use machina_persistence::{
    DeliveryState, PermissionDecision as DbDecision, RequestKind, RequestResolution, SendMode,
    StopReason, StoreConfig, ToolStatus, TurnOutcome,
};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use std::num::NonZeroU32;

const TRACE: &str = include_str!("../../../tests/compatibility/agent-sessions-v1.json");
type TestResult = Result<(), String>;

fn decode<T: DeserializeOwned>(raw: Value) -> Result<T, String> {
    serde_json::from_value(raw).map_err(|err| format!("{err:?}"))
}

fn s_err<T>(res: Result<T, SessionError>) -> Result<T, String> {
    res.map_err(|err| format!("{err:?}"))
}

async fn replay_trace(
    journal: &SqliteSessionJournal,
    trace: &Value,
) -> Result<(Owner, SessionScope), String> {
    let scope: SessionScope = decode(trace["scope"].clone())?;
    let owner = Owner::from(&scope);
    s_err(journal.claim(&owner).await)?;
    for step in decode::<Vec<Value>>(trace["steps"].clone())? {
        let cmd: CommandFrame = decode(json!({
            "protocolVersion": 1,
            "scope": scope,
            "command": step["command"],
        }))?;
        s_err(journal.append(&owner, JournalRecord::Intent(cmd)).await)?;
        for entry in decode::<Vec<Value>>(step["events"].clone())? {
            let event: EventFrame = decode(json!({
                "protocolVersion": 1,
                "scope": scope,
                "sequence": entry["sequence"],
                "event": entry["event"],
            }))?;
            s_err(journal.append(&owner, JournalRecord::Event(event)).await)?;
        }
    }
    Ok((owner, scope))
}

#[tokio::test(flavor = "current_thread")]
async fn replays_compatibility_traces_and_reconstructs_submissions_and_drafts() -> TestResult {
    let traces: Value = serde_json::from_str(TRACE).map_err(|err| format!("{err:?}"))?;
    let dir = tempfile::tempdir().map_err(|err| format!("{err:?}"))?;
    let db = dir.path().join("daemon-journal.sqlite3");

    let (rich_owner, min_owner) = {
        let journal = s_err(SqliteSessionJournal::open(&db))?;
        let (min_owner, _) = replay_trace(&journal, &traces["minimal"]).await?;
        s_err(journal.release(&min_owner).await)?;

        let (rich_owner, rich_scope) = replay_trace(&journal, &traces["rich"]).await?;
        let extras: Vec<Value> = decode(traces["additionalCommands"].clone())?;
        for idx in [1_usize, 2, 3, 5] {
            let cmd: CommandFrame = decode(json!({
                "protocolVersion": 1,
                "scope": rich_scope,
                "command": extras[idx],
            }))?;
            s_err(
                journal
                    .append(&rich_owner, JournalRecord::Intent(cmd))
                    .await,
            )?;
        }
        s_err(journal.release(&rich_owner).await)?;
        (rich_owner, min_owner)
    };

    let reopened = s_err(SqliteSessionJournal::open(&db))?;
    let min_state = s_err(reconstruct_conversation(&reopened, &min_owner.conversation, 2).await)?;
    assert_eq!(min_state.submissions.len(), 1);
    assert_eq!(min_state.submissions[0].text, "Hello");
    assert_eq!(min_state.submissions[0].text_output, "Hello back");
    assert_eq!(
        min_state.submissions[0].outcome,
        TurnOutcome::Completed(StopReason::EndTurn)
    );

    let rich_state = s_err(reconstruct_conversation(&reopened, &rich_owner.conversation, 4).await)?;
    assert_eq!(rich_state.draft, "Later");
    assert_eq!(rich_state.submissions.len(), 4);
    assert_eq!(rich_state.submissions[0].text, "Inspect the note");
    assert_eq!(
        rich_state.submissions[0]
            .attachments
            .iter()
            .map(|a| a.as_str())
            .collect::<Vec<_>>(),
        vec!["note"]
    );
    assert_eq!(
        rich_state.submissions[0].tools[0].status,
        ToolStatus::Denied
    );
    assert_eq!(
        rich_state.submissions[0].requests[0].resolution,
        RequestResolution::ResolvedPermission {
            decision: DbDecision::Deny
        }
    );
    assert_eq!(rich_state.submissions[1].text, "Explain");
    assert_eq!(rich_state.submissions[1].text_output, "Edit denied.");
    assert!(matches!(
        &rich_state.submissions[1].requests[0].kind,
        RequestKind::Input { prompt, .. } if prompt == "Length?"
    ));
    assert_eq!(
        rich_state.submissions[1].requests[0].resolution,
        RequestResolution::ResolvedInput {
            answer: Some("Short".to_owned())
        }
    );
    assert_eq!(rich_state.submissions[2].mode, SendMode::Queue);
    assert_eq!(rich_state.submissions[2].text, "Next");
    assert_eq!(rich_state.submissions[3].mode, SendMode::Steer);
    assert_eq!(rich_state.submissions[3].text, "Focus");
    assert!(!rich_state.has_actionable_pending());
    assert_eq!(
        reconstruct_conversation(&reopened, &rich_owner.conversation, 0)
            .await
            .err(),
        Some(SessionError::Invalid)
    );
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
async fn crash_recovery_and_stale_writer_fencing_work_through_session_journal() -> TestResult {
    let traces: Value = serde_json::from_str(TRACE).map_err(|err| format!("{err:?}"))?;
    let dir = tempfile::tempdir().map_err(|err| format!("{err:?}"))?;
    let db = dir.path().join("crash-bridge.sqlite3");
    let scope_a1: SessionScope = decode(traces["rich"]["scope"].clone())?;
    let mut scope_a2 = scope_a1.clone();
    scope_a2.attempt_id = decode(json!("a2"))?;
    let owner_a1 = Owner::from(&scope_a1);
    let owner_a2 = Owner::from(&scope_a2);

    let stale_writer = s_err(SqliteSessionJournal::open(&db))?;
    s_err(stale_writer.claim(&owner_a1).await)?;
    let submit_cmd: CommandFrame = decode(json!({
        "protocolVersion": 1,
        "scope": scope_a1,
        "command": traces["rich"]["steps"][1]["command"],
    }))?;
    let draft_cmd: CommandFrame = decode(json!({
        "protocolVersion": 1,
        "scope": scope_a1,
        "command": { "kind": "saveDraft", "text": "Keep me" },
    }))?;
    s_err(
        stale_writer
            .append(&owner_a1, JournalRecord::Intent(submit_cmd))
            .await,
    )?;
    s_err(
        stale_writer
            .append(&owner_a1, JournalRecord::Intent(draft_cmd))
            .await,
    )?;

    let recovered_writer = s_err(SqliteSessionJournal::open(&db))?;
    let state =
        s_err(reconstruct_conversation(&recovered_writer, &owner_a1.conversation, 10).await)?;
    assert_eq!(state.draft, "Keep me");
    assert_eq!(state.submissions.len(), 1);
    assert_eq!(state.submissions[0].delivery, DeliveryState::Unconfirmed);
    assert_eq!(state.submissions[0].outcome, TurnOutcome::Incomplete);

    assert_eq!(
        recovered_writer.claim(&owner_a2).await,
        Err(SessionError::Conflict)
    );
    s_err(recovered_writer.claim_recovery(&owner_a2).await)?;
    let stale_append: CommandFrame = decode(json!({
        "protocolVersion": 1,
        "scope": scope_a1,
        "command": { "kind": "saveDraft", "text": "Must fail" },
    }))?;
    assert_eq!(
        stale_writer
            .append(&owner_a1, JournalRecord::Intent(stale_append))
            .await,
        Err(SessionError::Stale)
    );
    assert_eq!(
        stale_writer.release(&owner_a1).await,
        Err(SessionError::Stale)
    );

    let req_event: EventFrame = decode(json!({
        "protocolVersion": 1,
        "scope": scope_a2,
        "sequence": 1,
        "event": traces["rich"]["steps"][1]["events"][4]["event"],
    }))?;
    s_err(
        recovered_writer
            .append(&owner_a2, JournalRecord::Event(req_event.clone()))
            .await,
    )?;
    assert_eq!(
        recovered_writer
            .append(&owner_a2, JournalRecord::Event(req_event))
            .await,
        Err(SessionError::Stale)
    );
    let mut wrong_profile = scope_a2.clone();
    wrong_profile.profile_id = machina_ipc_protocol::ProfileId(
        NonZeroU32::new(9).ok_or_else(|| "invalid nonzero".to_owned())?,
    );
    let wrong_cmd: CommandFrame = decode(json!({
        "protocolVersion": 1,
        "scope": wrong_profile,
        "command": { "kind": "saveDraft", "text": "wrong" },
    }))?;
    assert_eq!(
        recovered_writer
            .append(&owner_a2, JournalRecord::Intent(wrong_cmd))
            .await,
        Err(SessionError::Stale)
    );
    s_err(recovered_writer.release(&owner_a2).await)?;
    assert_readonly_reopen(&db, scope_a1).await
}

async fn assert_readonly_reopen(db: &std::path::Path, scope_a1: SessionScope) -> TestResult {
    let ro = s_err(SqliteSessionJournal::open_with_config(
        db,
        StoreConfig::read_only(),
    ))?;
    let mut scope_a3 = scope_a1;
    scope_a3.attempt_id = decode(json!("a3"))?;
    let owner_a3 = Owner::from(&scope_a3);
    assert_eq!(ro.claim(&owner_a3).await, Err(SessionError::Unavailable));
    let records = s_err(ro.read(&owner_a3.conversation, JournalOffset(0), 10).await)?;
    assert_eq!(records.len(), 3);
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
async fn rejects_expired_permission_competing_exclusive_writer_and_foreign_host() -> TestResult {
    let traces: Value = serde_json::from_str(TRACE).map_err(|err| format!("{err:?}"))?;
    let dir = tempfile::tempdir().map_err(|err| format!("{err:?}"))?;
    let db = dir.path().join("bridge-guards.sqlite3");
    let scope_a1: SessionScope = decode(traces["rich"]["scope"].clone())?;
    let mut scope_a2 = scope_a1.clone();
    scope_a2.attempt_id = decode(json!("a2"))?;
    let owner_a1 = Owner::from(&scope_a1);
    let owner_a2 = Owner::from(&scope_a2);

    let journal = s_err(SqliteSessionJournal::open_exclusive(
        &db,
        StoreConfig::default(),
    ))?;
    s_err(journal.claim(&owner_a1).await)?;
    assert_eq!(journal.claim(&owner_a2).await, Err(SessionError::Conflict));

    let submit_cmd: CommandFrame = decode(json!({
        "protocolVersion": 1,
        "scope": scope_a1,
        "command": traces["rich"]["steps"][1]["command"],
    }))?;
    let perm_req: EventFrame = decode(json!({
        "protocolVersion": 1,
        "scope": scope_a1,
        "sequence": 1,
        "event": traces["rich"]["steps"][1]["events"][4]["event"],
    }))?;
    s_err(
        journal
            .append(&owner_a1, JournalRecord::Intent(submit_cmd))
            .await,
    )?;
    s_err(
        journal
            .append(&owner_a1, JournalRecord::Event(perm_req))
            .await,
    )?;
    drop(journal);

    let takeover = s_err(SqliteSessionJournal::open(&db))?;
    assert_eq!(takeover.claim(&owner_a2).await, Err(SessionError::Conflict));
    s_err(takeover.claim_recovery(&owner_a2).await)?;
    let expired_reply: CommandFrame = decode(json!({
        "protocolVersion": 1,
        "scope": scope_a2,
        "command": traces["rich"]["steps"][2]["command"],
    }))?;
    assert!(matches!(
        expired_reply.command,
        SessionCommand::Permission { .. }
    ));
    assert_eq!(
        takeover
            .append(&owner_a2, JournalRecord::Intent(expired_reply))
            .await,
        Err(SessionError::Stale)
    );
    s_err(takeover.release(&owner_a2).await)?;

    let host_db = dir.path().join("host-pinned.sqlite3");
    let pinned = s_err(SqliteSessionJournal::open_for_host(
        &host_db,
        DomainExecutionHost::Windows,
    ))?;
    assert_eq!(pinned.claim(&owner_a1).await, Err(SessionError::Stale));
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
async fn queue_promotion_round_trips_through_bridge_and_rejects_bad_retries() -> TestResult {
    let traces: Value = serde_json::from_str(TRACE).map_err(|err| format!("{err:?}"))?;
    let dir = tempfile::tempdir().map_err(|err| format!("{err:?}"))?;
    let db = dir.path().join("bridge-queue-promote.sqlite3");
    let scope_a1: SessionScope = decode(traces["rich"]["scope"].clone())?;
    let owner_a1 = Owner::from(&scope_a1);

    let journal = s_err(SqliteSessionJournal::open(&db))?;
    s_err(journal.claim(&owner_a1).await)?;
    let queue_cmd: CommandFrame = decode(json!({
        "protocolVersion": 1,
        "scope": scope_a1,
        "command": {
            "kind": "submit",
            "turn": { "turnId": "t2", "submissionId": "s2" },
            "mode": "queue",
            "text": "Follow up",
            "attachments": ["a1"]
        }
    }))?;
    s_err(
        journal
            .append(&owner_a1, JournalRecord::Intent(queue_cmd.clone()))
            .await,
    )?;
    let before = s_err(reconstruct_conversation(&journal, &owner_a1.conversation, 8).await)?;
    assert_eq!(before.submissions.len(), 1);
    assert_eq!(before.submissions[0].mode, SendMode::Queue);
    assert_eq!(before.submissions[0].delivery, DeliveryState::Queued);

    let promote_cmd: CommandFrame = decode(json!({
        "protocolVersion": 1,
        "scope": scope_a1,
        "command": {
            "kind": "submit",
            "turn": { "turnId": "t2", "submissionId": "s2" },
            "mode": "send",
            "text": "Follow up",
            "attachments": ["a1"]
        }
    }))?;
    s_err(
        journal
            .append(&owner_a1, JournalRecord::Intent(promote_cmd.clone()))
            .await,
    )?;
    assert_eq!(
        journal
            .append(&owner_a1, JournalRecord::Intent(promote_cmd))
            .await,
        Err(SessionError::Conflict)
    );
    assert_eq!(
        journal
            .append(&owner_a1, JournalRecord::Intent(queue_cmd))
            .await,
        Err(SessionError::Conflict)
    );
    s_err(journal.release(&owner_a1).await)?;

    let reopened = s_err(SqliteSessionJournal::open(&db))?;
    let after = s_err(reconstruct_conversation(&reopened, &owner_a1.conversation, 8).await)?;
    assert_eq!(after.submissions.len(), 1);
    assert_eq!(after.submissions[0].mode, SendMode::Send);
    assert_eq!(after.submissions[0].delivery, DeliveryState::Unconfirmed);
    assert_eq!(after.submissions[0].text, "Follow up");
    Ok(())
}
