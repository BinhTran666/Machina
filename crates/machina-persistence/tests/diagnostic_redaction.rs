//! Redaction guarantees for diagnostics, debug formatting, and persistence errors.

use machina_domain::session::{
    AttemptId, Conversation, DistroId, EventOrder, ExecutionHost, ProfileId, ProviderId, SessionId,
    SessionScope, SubmissionId, ToolCallId, Turn, TurnId, WorktreeId,
};
use machina_persistence::{
    BindingKey, JournalEvent, JournalIntent, JournalOffset, PersistenceError, ProfileBinding,
    SendMode, SessionJournalStore, StoreConfig, ToolStatus, TurnUpdate,
};
use std::{fs, num::NonZeroU32};

type TestResult = Result<(), Box<dyn std::error::Error>>;

fn collect_redaction_errors(
    store: &SessionJournalStore,
    lease: &machina_persistence::WriterLease,
    s: &SessionScope,
    binding: &ProfileBinding,
    t1: &Turn,
) -> Result<String, Box<dyn std::error::Error>> {
    let dir = tempfile::tempdir()?;
    let blocking_file = dir.path().join("CANARY_PATH_SECRET");
    fs::write(&blocking_file, b"sentinel")?;
    let init_err = SessionJournalStore::open(
        blocking_file.join("missing.sqlite3"),
        StoreConfig::default(),
    )
    .err()
    .ok_or("expected init failure")?;

    let mut conflict_binding = binding.clone();
    conflict_binding.binding_key =
        BindingKey::new("CANARY_PATH_SECRET_KEY").map_err(|_| "bad key")?;
    let profile_err = store
        .bind_profile(&conflict_binding)
        .err()
        .ok_or("expected profile conflict")?;
    let dup_err = store
        .commit_intent(
            lease,
            s,
            &JournalIntent::Submit {
                turn: t1.clone(),
                mode: SendMode::Send,
                text: "CANARY_BODY_PROMPT".to_owned(),
                attachments: Vec::new(),
            },
        )
        .err()
        .ok_or("expected duplicate submission")?;
    let req_err = store
        .commit_intent(
            lease,
            s,
            &JournalIntent::Permission {
                turn: t1.clone(),
                request_id: machina_domain::session::RequestId::new("missing")
                    .map_err(|_| "bad req")?,
                decision: machina_persistence::PermissionDecision::Deny,
            },
        )
        .err()
        .ok_or("expected expired approval")?;
    Ok(format!(
        "{init_err} {init_err:?} {profile_err} {profile_err:?} {dup_err} {dup_err:?} {req_err} {req_err:?}"
    ))
}

#[test]
fn diagnostics_and_debug_output_redact_private_content_and_secrets() -> TestResult {
    let canaries = [
        "CANARY_BODY_PROMPT",
        "sk-proj-CANARY999",
        "CANARY_DRAFT_TEXT",
        "ghp_CANARY1234",
        "CANARY_TOOL_OUTPUT",
        "Bearer CANARY_JWT",
        "alice.smith@example.invalid",
        "/home/alice/.claude/CANARY_DIR",
        "CANARY_ALIAS",
        "CANARY_PATH_SECRET",
    ];
    let store = SessionJournalStore::open_in_memory(StoreConfig::default())?;
    let host = ExecutionHost::Wsl(DistroId::new("Ubuntu").map_err(|_| "bad distro")?);
    let s = SessionScope {
        conversation: Conversation {
            host: host.clone(),
            worktree: WorktreeId::new("Oak/a").map_err(|_| "bad worktree")?,
            provider: ProviderId::new("sample").map_err(|_| "bad provider")?,
            profile: ProfileId(NonZeroU32::MIN),
            session: SessionId::new("main").map_err(|_| "bad session")?,
        },
        attempt: AttemptId::new("a1").map_err(|_| "bad attempt")?,
    };
    let binding = ProfileBinding {
        host,
        provider: s.conversation.provider.clone(),
        profile: s.conversation.profile,
        binding_key: BindingKey::new("alice.smith@example.invalid").map_err(|_| "bad key")?,
        display_alias: "CANARY_ALIAS /home/alice/.claude/CANARY_DIR".to_owned(),
    };
    store.bind_profile(&binding)?;
    let lease = store.claim_exclusive(&s)?;
    let t1 = Turn {
        turn: TurnId::new("t1").map_err(|_| "bad turn")?,
        submission: SubmissionId::new("s1").map_err(|_| "bad sub")?,
    };
    let submit_receipt = store.commit_intent(
        &lease,
        &s,
        &JournalIntent::Submit {
            turn: t1.clone(),
            mode: SendMode::Send,
            text: "CANARY_BODY_PROMPT sk-proj-CANARY999".to_owned(),
            attachments: Vec::new(),
        },
    )?;
    assert_eq!(submit_receipt.offset(), JournalOffset(1));
    let draft_receipt = store.commit_intent(
        &lease,
        &s,
        &JournalIntent::SaveDraft {
            text: "CANARY_DRAFT_TEXT ghp_CANARY1234".to_owned(),
        },
    )?;
    assert_eq!(draft_receipt.offset(), JournalOffset(2));
    store.append_event(
        &lease,
        &s,
        EventOrder(NonZeroU32::MIN),
        &JournalEvent::Turn {
            turn: t1.clone(),
            update: TurnUpdate::Tool {
                tool_call_id: ToolCallId::new("tool1").map_err(|_| "bad tool")?,
                title: "Bearer CANARY_JWT".to_owned(),
                status: ToolStatus::Completed,
                output: "CANARY_TOOL_OUTPUT".to_owned(),
            },
        },
    )?;

    let error_text = collect_redaction_errors(&store, &lease, &s, &binding, &t1)?;
    let diag = store.diagnostic_summary()?;
    let page = store.read_page(&s.conversation, JournalOffset(0), 20)?;
    let recovered = store.recover_conversation(&s.conversation)?;
    let err_dump = format!(
        "{diag:?} {diag} {binding:?} {} {page:?} {recovered:?} {:?} {:?} {:?} {lease:?} {error_text}",
        PersistenceError::DiskFull,
        recovered.submissions,
        recovered.submissions[0].tools,
        recovered.submissions[0].requests
    );
    for canary in canaries {
        assert!(!err_dump.contains(canary), "leaked canary: {canary}");
    }
    Ok(())
}
