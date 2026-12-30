//! Schema upgrades, failed migration rollback, and future schema preservation.

use machina_domain::session::{
    AttemptId, Conversation, ExecutionHost, ProfileId, ProviderId, SessionId, SessionScope,
    WorktreeId,
};
use machina_persistence::{
    CURRENT_SCHEMA_VERSION, DeliveryState, PersistenceError, SessionJournalStore, StoreConfig,
    TurnOutcome,
};
use rusqlite::{Connection, params};
use std::num::NonZeroU32;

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
