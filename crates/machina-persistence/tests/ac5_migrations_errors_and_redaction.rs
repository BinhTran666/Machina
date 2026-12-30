//! AC5: Schema upgrade, failed migration rollback, initialization failure,
//! corruption, disk errors, bounded pagination, and diagnostic redaction.

use machina_domain::session::{
    AttemptId, Conversation, DistroId, EventOrder, ExecutionHost, ProfileId, ProviderId, SessionId,
    SessionScope, SubmissionId, ToolCallId, Turn, TurnId, WorktreeId,
};
use machina_persistence::{
    BindingKey, CURRENT_SCHEMA_VERSION, DeliveryState, JournalEvent, JournalIntent, JournalOffset,
    PersistenceError, ProfileBinding, SendMode, SessionJournalStore, StoreConfig, ToolStatus,
    TurnOutcome, TurnUpdate,
};
use rusqlite::{Connection, params};
use std::{fs, num::NonZeroU32};

type TestResult = Result<(), Box<dyn std::error::Error>>;

const V1_SEED_SQL: &str = "
CREATE TABLE store_metadata (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    bound_host_kind TEXT,
    bound_host_distro TEXT
) STRICT;
INSERT INTO store_metadata VALUES (1, 'windows', '');
CREATE TABLE conversations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    host_kind TEXT NOT NULL,
    host_distro TEXT NOT NULL DEFAULT '',
    worktree_id TEXT NOT NULL,
    provider_id TEXT NOT NULL,
    profile_id INTEGER NOT NULL CHECK (profile_id > 0),
    session_id TEXT NOT NULL,
    writer_generation INTEGER NOT NULL DEFAULT 0,
    active_attempt_id TEXT,
    last_offset INTEGER NOT NULL DEFAULT 0,
    UNIQUE (host_kind, host_distro, worktree_id, provider_id, profile_id, session_id)
) STRICT;
CREATE TABLE conversation_attempts (
    conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE RESTRICT,
    attempt_id TEXT NOT NULL,
    generation INTEGER NOT NULL,
    status TEXT NOT NULL,
    last_event_seq INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (conversation_id, attempt_id)
) STRICT;
CREATE TABLE journal_records (
    conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE RESTRICT,
    journal_offset INTEGER NOT NULL,
    attempt_id TEXT NOT NULL,
    record_kind TEXT NOT NULL,
    event_sequence INTEGER,
    payload_json TEXT NOT NULL,
    PRIMARY KEY (conversation_id, journal_offset)
) STRICT;
CREATE TABLE submissions (
    conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE RESTRICT,
    submission_id TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    attempt_id TEXT NOT NULL,
    intent_offset INTEGER NOT NULL,
    send_mode TEXT NOT NULL,
    delivery_state TEXT NOT NULL,
    terminal_kind TEXT,
    PRIMARY KEY (conversation_id, submission_id)
) STRICT;
CREATE TABLE pending_requests (
    conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE RESTRICT,
    attempt_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    submission_id TEXT NOT NULL,
    request_kind TEXT NOT NULL,
    state TEXT NOT NULL,
    decision_intent_offset INTEGER,
    resolved_offset INTEGER,
    PRIMARY KEY (conversation_id, attempt_id, request_id)
) STRICT;
PRAGMA user_version = 1;
";

fn windows_scope(attempt: &str) -> Result<SessionScope, Box<dyn std::error::Error>> {
    Ok(SessionScope {
        conversation: Conversation {
            host: ExecutionHost::Windows,
            worktree: WorktreeId::new("Oak/a").map_err(|_| "bad worktree")?,
            provider: ProviderId::new("sample").map_err(|_| "bad provider")?,
            profile: ProfileId(NonZeroU32::MIN),
            session: SessionId::new("main").map_err(|_| "bad session")?,
        },
        attempt: AttemptId::new(attempt).map_err(|_| "bad attempt")?,
    })
}

fn seed_v1_db(path: &std::path::Path) -> TestResult {
    let conn = Connection::open(path)?;
    conn.execute_batch(V1_SEED_SQL)?;
    conn.execute(
        "INSERT INTO conversations (id, host_kind, host_distro, worktree_id, provider_id, profile_id, session_id, writer_generation, active_attempt_id, last_offset)
         VALUES (1, 'windows', '', 'Oak/a', 'sample', 1, 'main', 1, 'a1', 2)",
        [],
    )?;
    conn.execute(
        "INSERT INTO conversation_attempts VALUES (1, 'a1', 1, 'active', 0)",
        [],
    )?;
    let submit_json = r#"{"kind":"submit","turn":{"turnId":"t1","submissionId":"s1"},"mode":"send","text":"Legacy prompt","attachments":[]}"#;
    let draft_json = r#"{"kind":"saveDraft","text":"Legacy draft"}"#;
    conn.execute(
        "INSERT INTO journal_records VALUES (1, 1, 'a1', 'intent', NULL, ?1)",
        params![submit_json],
    )?;
    conn.execute(
        "INSERT INTO journal_records VALUES (1, 2, 'a1', 'intent', NULL, ?1)",
        params![draft_json],
    )?;
    conn.execute(
        "INSERT INTO submissions VALUES (1, 's1', 't1', 'a1', 1, 'send', 'unconfirmed', NULL)",
        [],
    )?;
    Ok(())
}

#[test]
fn migrates_v1_to_v2_and_backfills_drafts_non_destructively() -> TestResult {
    let dir = tempfile::tempdir()?;
    let db = dir.path().join("v1.sqlite3");
    seed_v1_db(&db)?;

    let store = SessionJournalStore::open(&db, StoreConfig::default())?;
    assert_eq!(store.schema_version()?, CURRENT_SCHEMA_VERSION);
    let s = windows_scope("a1")?;
    assert_eq!(store.current_draft(&s.conversation)?, "Legacy draft");
    let recovered = store.recover_conversation(&s.conversation)?;
    assert_eq!(recovered.submissions.len(), 1);
    assert_eq!(recovered.submissions[0].text, "Legacy prompt");
    assert_eq!(
        recovered.submissions[0].delivery,
        DeliveryState::Unconfirmed
    );
    assert_eq!(recovered.submissions[0].outcome, TurnOutcome::Incomplete);
    Ok(())
}

#[test]
fn failed_migration_and_future_schema_preserve_existing_data() -> TestResult {
    let dir = tempfile::tempdir()?;
    let broken_v1 = dir.path().join("broken-v1.sqlite3");
    seed_v1_db(&broken_v1)?;
    {
        let conn = Connection::open(&broken_v1)?;
        // Force V2 DDL failure without touching existing V1 records.
        conn.execute_batch("CREATE TABLE conversation_drafts (conflict INTEGER) STRICT;")?;
    }
    let err = SessionJournalStore::open(&broken_v1, StoreConfig::default()).err();
    assert!(matches!(
        err,
        Some(PersistenceError::MigrationFailed { from: 1, to: 2, .. })
    ));
    let conn = Connection::open(&broken_v1)?;
    let version: u32 = conn.pragma_query_value(None, "user_version", |r| r.get(0))?;
    let count: i64 = conn.query_row("SELECT COUNT(*) FROM journal_records", [], |r| r.get(0))?;
    assert_eq!(version, 1);
    assert_eq!(count, 2);

    let future = dir.path().join("future.sqlite3");
    {
        let conn = Connection::open(&future)?;
        conn.execute_batch("CREATE TABLE sentinel (v TEXT) STRICT; INSERT INTO sentinel VALUES ('keep'); PRAGMA user_version = 99;")?;
    }
    assert_eq!(
        SessionJournalStore::open(&future, StoreConfig::default()).err(),
        Some(PersistenceError::UnsupportedSchemaVersion {
            found: 99,
            supported: CURRENT_SCHEMA_VERSION,
        })
    );
    let conn = Connection::open(&future)?;
    let kept: String = conn.query_row("SELECT v FROM sentinel", [], |r| r.get(0))?;
    assert_eq!(kept, "keep");
    Ok(())
}

#[test]
fn rejects_corrupt_and_invalid_paths_without_truncating_data() -> TestResult {
    let dir = tempfile::tempdir()?;
    assert!(matches!(
        SessionJournalStore::open(dir.path(), StoreConfig::default()).err(),
        Some(PersistenceError::InitializationFailed { .. })
    ));
    let not_a_dir = dir.path().join("plain-file");
    let sentinel = b"NOT-A-SQLITE-FILE-PRESERVE-ME";
    fs::write(&not_a_dir, sentinel)?;
    let nested = not_a_dir.join("db.sqlite3");
    assert!(matches!(
        SessionJournalStore::open(&nested, StoreConfig::default()).err(),
        Some(PersistenceError::InitializationFailed { .. })
    ));
    let err = SessionJournalStore::open(&not_a_dir, StoreConfig::default()).err();
    assert!(matches!(
        err,
        Some(PersistenceError::Corruption { .. } | PersistenceError::InitializationFailed { .. })
    ));
    assert_eq!(fs::read(&not_a_dir)?, sentinel);
    Ok(())
}

#[test]
fn enforces_disk_full_and_read_only_without_losing_committed_data() -> TestResult {
    let dir = tempfile::tempdir()?;
    let db = dir.path().join("limits.sqlite3");
    let s = windows_scope("a1")?;
    let initial_bytes = {
        let store = SessionJournalStore::open(&db, StoreConfig::default())?;
        let lease = store.claim_exclusive(&s)?;
        let receipt = store.commit_intent(
            &lease,
            &s,
            &JournalIntent::SaveDraft {
                text: "keep-safe".to_owned(),
            },
        )?;
        assert_eq!(receipt.offset(), JournalOffset(1));
        fs::metadata(&db)?.len()
    };

    let limited_cfg = StoreConfig {
        max_database_bytes: Some(initial_bytes.max(4096)),
        ..StoreConfig::default()
    };
    {
        let store = SessionJournalStore::open(&db, limited_cfg)?;
        let lease = store.claim_takeover(&windows_scope("a2")?)?;
        let large_text = "x".repeat(256 * 1024);
        assert_eq!(
            store.commit_intent(
                &lease,
                &windows_scope("a2")?,
                &JournalIntent::SaveDraft { text: large_text },
            ),
            Err(PersistenceError::DiskFull)
        );
    }

    let ro = SessionJournalStore::open(&db, StoreConfig::read_only())?;
    assert_eq!(ro.current_draft(&s.conversation)?, "keep-safe");
    assert_eq!(
        ro.read_page(&s.conversation, JournalOffset(0), 20)?
            .records
            .len(),
        1
    );
    assert_eq!(
        ro.claim_takeover(&windows_scope("a3")?).err(),
        Some(PersistenceError::ReadOnly)
    );
    drop(ro);

    // OS-level read-only file attribute test (restored writable before tempdir cleanup).
    let mut perms = fs::metadata(&db)?.permissions();
    perms.set_readonly(true);
    fs::set_permissions(&db, perms)?;
    let os_ro_result = (|| -> TestResult {
        let store = SessionJournalStore::open(&db, StoreConfig::default())?;
        assert_eq!(store.current_draft(&s.conversation)?, "keep-safe");
        assert_eq!(
            store.claim_takeover(&windows_scope("a4")?).err(),
            Some(PersistenceError::ReadOnly)
        );
        Ok(())
    })();
    let mut restore = fs::metadata(&db)?.permissions();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        restore.set_mode(0o644);
    }
    #[cfg(not(unix))]
    #[expect(
        clippy::permissions_set_readonly_false,
        reason = "restore temporary fixture file writability on non-Unix hosts before cleanup"
    )]
    restore.set_readonly(false);
    fs::set_permissions(&db, restore)?;
    os_ro_result?;
    Ok(())
}

#[test]
fn paginates_history_with_bounded_limits() -> TestResult {
    let config = StoreConfig {
        max_page_size: 10,
        ..StoreConfig::default()
    };
    let store = SessionJournalStore::open_in_memory(config)?;
    let s = windows_scope("a1")?;
    let lease = store.claim_exclusive(&s)?;
    for i in 1..=65_u32 {
        let receipt = store.commit_intent(
            &lease,
            &s,
            &JournalIntent::SaveDraft {
                text: format!("draft-{i}"),
            },
        )?;
        assert_eq!(receipt.offset(), JournalOffset(u64::from(i)));
    }

    let zero_page = store.read_page(&s.conversation, JournalOffset(0), 0)?;
    assert!(zero_page.records.is_empty());
    assert!(zero_page.has_more);
    assert_eq!(zero_page.next_offset, JournalOffset(0));

    let capped = store.read_page(&s.conversation, JournalOffset(0), u32::MAX)?;
    assert_eq!(capped.records.len(), 10);
    assert!(capped.has_more);
    assert_eq!(capped.next_offset, JournalOffset(10));

    let mut cursor = JournalOffset(0);
    let mut seen = Vec::new();
    loop {
        let page = store.read_page(&s.conversation, cursor, 7)?;
        assert!(page.records.len() <= 7);
        seen.extend(page.records.iter().map(|r| r.offset.0));
        cursor = page.next_offset;
        if !page.has_more {
            break;
        }
    }
    let expected: Vec<u64> = (1..=65).collect();
    assert_eq!(seen, expected);
    Ok(())
}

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
