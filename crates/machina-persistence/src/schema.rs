//! Versioned STRICT SQLite schema and non-destructive migrations.

use crate::{
    codec::{columns_to_host, decode_intent, host_to_columns},
    error::{PersistenceError, classify_sqlite_error, sqlite_extended_code},
    model::{JournalIntent, StoreConfig},
};
use machina_domain::session::ExecutionHost;
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use std::time::Duration;

/// Latest durable schema version supported by this crate.
pub const CURRENT_SCHEMA_VERSION: u32 = 2;

const SCHEMA_V1_SQL: &str = "
CREATE TABLE store_metadata (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    bound_host_kind TEXT,
    bound_host_distro TEXT
) STRICT;
INSERT INTO store_metadata (singleton, bound_host_kind, bound_host_distro) VALUES (1, NULL, NULL);
CREATE TABLE conversations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    host_kind TEXT NOT NULL,
    host_distro TEXT NOT NULL DEFAULT '',
    worktree_id TEXT NOT NULL,
    provider_id TEXT NOT NULL,
    profile_id INTEGER NOT NULL CHECK (profile_id > 0),
    session_id TEXT NOT NULL,
    writer_generation INTEGER NOT NULL DEFAULT 0 CHECK (writer_generation >= 0),
    active_attempt_id TEXT,
    last_offset INTEGER NOT NULL DEFAULT 0 CHECK (last_offset >= 0),
    UNIQUE (host_kind, host_distro, worktree_id, provider_id, profile_id, session_id),
    CHECK (
        (host_kind IN ('windows', 'macos', 'linux') AND host_distro = '') OR
        (host_kind = 'wsl' AND length(host_distro) > 0)
    )
) STRICT;
CREATE TABLE conversation_attempts (
    conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE RESTRICT,
    attempt_id TEXT NOT NULL,
    generation INTEGER NOT NULL CHECK (generation > 0),
    status TEXT NOT NULL CHECK (status IN ('active', 'released', 'superseded')),
    last_event_seq INTEGER NOT NULL DEFAULT 0 CHECK (last_event_seq >= 0),
    PRIMARY KEY (conversation_id, attempt_id)
) STRICT;
CREATE TABLE journal_records (
    conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE RESTRICT,
    journal_offset INTEGER NOT NULL CHECK (journal_offset > 0),
    attempt_id TEXT NOT NULL,
    record_kind TEXT NOT NULL CHECK (record_kind IN ('intent', 'event')),
    event_sequence INTEGER CHECK (
        (record_kind = 'intent' AND event_sequence IS NULL) OR
        (record_kind = 'event' AND event_sequence > 0)
    ),
    payload_json TEXT NOT NULL,
    PRIMARY KEY (conversation_id, journal_offset),
    FOREIGN KEY (conversation_id, attempt_id)
        REFERENCES conversation_attempts(conversation_id, attempt_id) ON DELETE RESTRICT
) STRICT;
CREATE UNIQUE INDEX idx_journal_unique_event_seq
    ON journal_records(conversation_id, attempt_id, event_sequence)
    WHERE event_sequence IS NOT NULL;
CREATE TABLE submissions (
    conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE RESTRICT,
    submission_id TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    attempt_id TEXT NOT NULL,
    intent_offset INTEGER NOT NULL CHECK (intent_offset > 0),
    send_mode TEXT NOT NULL CHECK (send_mode IN ('send', 'queue', 'steer')),
    delivery_state TEXT NOT NULL CHECK (delivery_state IN ('unconfirmed', 'queued', 'acknowledged', 'not_sent')),
    terminal_kind TEXT CHECK (terminal_kind IS NULL OR terminal_kind IN ('completed', 'failed')),
    PRIMARY KEY (conversation_id, submission_id)
) STRICT;
CREATE TABLE pending_requests (
    conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE RESTRICT,
    attempt_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    submission_id TEXT NOT NULL,
    request_kind TEXT NOT NULL CHECK (request_kind IN ('permission', 'input')),
    state TEXT NOT NULL CHECK (state IN ('pending', 'resolved', 'expired')),
    decision_intent_offset INTEGER,
    resolved_offset INTEGER,
    PRIMARY KEY (conversation_id, attempt_id, request_id)
) STRICT;
";

const SCHEMA_V2_SQL: &str = "
CREATE TABLE schema_migrations (
    version INTEGER PRIMARY KEY CHECK (version > 0),
    description TEXT NOT NULL
) STRICT;
CREATE TABLE profile_bindings (
    host_kind TEXT NOT NULL,
    host_distro TEXT NOT NULL DEFAULT '',
    provider_id TEXT NOT NULL,
    profile_id INTEGER NOT NULL CHECK (profile_id > 0),
    binding_key TEXT NOT NULL,
    display_alias TEXT NOT NULL,
    PRIMARY KEY (host_kind, host_distro, provider_id, profile_id),
    CHECK (
        (host_kind IN ('windows', 'macos', 'linux') AND host_distro = '') OR
        (host_kind = 'wsl' AND length(host_distro) > 0)
    )
) STRICT;
CREATE TABLE conversation_drafts (
    conversation_id INTEGER PRIMARY KEY REFERENCES conversations(id) ON DELETE RESTRICT,
    draft_text TEXT NOT NULL,
    updated_offset INTEGER NOT NULL CHECK (updated_offset > 0)
) STRICT;
INSERT OR IGNORE INTO schema_migrations (version, description) VALUES
    (1, 'core_session_journal'),
    (2, 'profile_bindings_and_drafts');
";

pub(crate) fn initialize_connection(
    conn: &mut Connection,
    config: &StoreConfig,
    is_memory: bool,
) -> Result<Option<ExecutionHost>, PersistenceError> {
    conn.busy_timeout(Duration::from_millis(u64::from(config.busy_timeout_ms)))
        .map_err(|err| classify_sqlite_error("busy_timeout", &err))?;
    conn.pragma_update(None, "foreign_keys", "ON")
        .map_err(|err| classify_sqlite_error("foreign_keys", &err))?;
    conn.pragma_update(None, "temp_store", "MEMORY")
        .map_err(|err| classify_sqlite_error("temp_store", &err))?;

    let check: String = conn
        .query_row("PRAGMA quick_check(1)", [], |row| row.get(0))
        .map_err(|err| classify_sqlite_error("open_check", &err))?;
    if check != "ok" {
        return Err(PersistenceError::Corruption {
            stage: "open_check",
        });
    }

    if config.read_only {
        conn.pragma_update(None, "query_only", "ON")
            .map_err(|err| classify_sqlite_error("query_only", &err))?;
        let version = read_user_version(conn)?;
        if version > CURRENT_SCHEMA_VERSION {
            return Err(PersistenceError::UnsupportedSchemaVersion {
                found: version,
                supported: CURRENT_SCHEMA_VERSION,
            });
        }
        if version < CURRENT_SCHEMA_VERSION {
            return Err(PersistenceError::ReadOnly);
        }
        return verify_host_binding_readonly(conn, config.bound_host.as_ref());
    }

    let version = read_user_version(conn)?;
    if version > CURRENT_SCHEMA_VERSION {
        return Err(PersistenceError::UnsupportedSchemaVersion {
            found: version,
            supported: CURRENT_SCHEMA_VERSION,
        });
    }

    configure_write_pragmas(conn, config, is_memory, version)?;

    if version == 0 {
        migrate_v0_to_v1(conn)?;
        migrate_v1_to_v2(conn)?;
    } else if version == 1 {
        migrate_v1_to_v2(conn)?;
    }

    verify_and_persist_host_binding(conn, config.bound_host.as_ref())
}

fn configure_write_pragmas(
    conn: &Connection,
    config: &StoreConfig,
    is_memory: bool,
    version: u32,
) -> Result<(), PersistenceError> {
    if !is_memory {
        let current_mode: String = conn
            .pragma_query_value(None, "journal_mode", |row| row.get(0))
            .map_err(|err| classify_sqlite_error("journal_mode", &err))?;
        if !current_mode.eq_ignore_ascii_case("wal") {
            let applied: Result<String, rusqlite::Error> =
                conn.pragma_update_and_check(None, "journal_mode", "WAL", |row| row.get(0));
            match applied {
                Ok(mode) if mode.eq_ignore_ascii_case("wal") => {}
                Ok(_) => {
                    return Err(PersistenceError::StorageIo {
                        operation: "journal_mode",
                        code: None,
                    });
                }
                Err(err) => {
                    let mapped = classify_sqlite_error("journal_mode", &err);
                    if mapped != PersistenceError::ReadOnly || version < CURRENT_SCHEMA_VERSION {
                        return Err(mapped);
                    }
                }
            }
        }
    }

    conn.pragma_update(None, "synchronous", "FULL")
        .map_err(|err| classify_sqlite_error("synchronous", &err))?;

    if let Some(max_bytes) = config.max_database_bytes {
        let page_size_i64: i64 = conn
            .pragma_query_value(None, "page_size", |row| row.get(0))
            .map_err(|err| classify_sqlite_error("page_size", &err))?;
        let page_size = u64::try_from(page_size_i64).unwrap_or(4096).max(1);
        let max_pages_u64 = (max_bytes / page_size).max(1);
        let max_pages = i64::try_from(max_pages_u64).unwrap_or(i64::MAX);
        let _: i64 = conn
            .pragma_update_and_check(None, "max_page_count", max_pages, |row| row.get(0))
            .map_err(|err| classify_sqlite_error("max_page_count", &err))?;
    }
    Ok(())
}

fn read_user_version(conn: &Connection) -> Result<u32, PersistenceError> {
    conn.pragma_query_value(None, "user_version", |row| row.get(0))
        .map_err(|err| classify_sqlite_error("user_version", &err))
}

fn migrate_v0_to_v1(conn: &mut Connection) -> Result<(), PersistenceError> {
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|err| map_migration_error(0, 1, &err))?;
    tx.execute_batch(SCHEMA_V1_SQL)
        .map_err(|err| map_migration_error(0, 1, &err))?;
    tx.pragma_update(None, "user_version", 1_u32)
        .map_err(|err| map_migration_error(0, 1, &err))?;
    tx.commit().map_err(|err| map_migration_error(0, 1, &err))
}

fn migrate_v1_to_v2(conn: &mut Connection) -> Result<(), PersistenceError> {
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|err| map_migration_error(1, 2, &err))?;
    tx.execute_batch(SCHEMA_V2_SQL)
        .map_err(|err| map_migration_error(1, 2, &err))?;

    let drafts = {
        let mut stmt = tx
            .prepare(
                "SELECT conversation_id, journal_offset, payload_json
                 FROM journal_records
                 WHERE record_kind = 'intent'
                 ORDER BY conversation_id ASC, journal_offset ASC",
            )
            .map_err(|err| map_migration_error(1, 2, &err))?;
        let mut rows = stmt
            .query([])
            .map_err(|err| map_migration_error(1, 2, &err))?;
        let mut collected = Vec::new();
        while let Some(row) = rows.next().map_err(|err| map_migration_error(1, 2, &err))? {
            let conversation_id: i64 = row.get(0).map_err(|err| map_migration_error(1, 2, &err))?;
            let offset: i64 = row.get(1).map_err(|err| map_migration_error(1, 2, &err))?;
            let payload: String = row.get(2).map_err(|err| map_migration_error(1, 2, &err))?;
            if let JournalIntent::SaveDraft { text } = decode_intent(&payload)? {
                collected.push((conversation_id, offset, text));
            }
        }
        collected
    };

    for (conversation_id, offset, text) in drafts {
        let _ = tx
            .execute(
                "INSERT INTO conversation_drafts (conversation_id, draft_text, updated_offset)
                 VALUES (?1, ?2, ?3)
                 ON CONFLICT(conversation_id) DO UPDATE
                     SET draft_text = excluded.draft_text,
                         updated_offset = excluded.updated_offset",
                params![conversation_id, text, offset],
            )
            .map_err(|err| map_migration_error(1, 2, &err))?;
    }

    tx.pragma_update(None, "user_version", 2_u32)
        .map_err(|err| map_migration_error(1, 2, &err))?;
    tx.commit().map_err(|err| map_migration_error(1, 2, &err))
}

fn map_migration_error(from: u32, to: u32, err: &rusqlite::Error) -> PersistenceError {
    match classify_sqlite_error("migration", err) {
        PersistenceError::DiskFull => PersistenceError::DiskFull,
        PersistenceError::ReadOnly => PersistenceError::ReadOnly,
        PersistenceError::Corruption { .. } => PersistenceError::Corruption { stage: "migration" },
        PersistenceError::Busy => PersistenceError::Busy,
        PersistenceError::InitializationFailed { .. }
        | PersistenceError::UnsupportedSchemaVersion { .. }
        | PersistenceError::MigrationFailed { .. }
        | PersistenceError::StorageIo { .. }
        | PersistenceError::WriterConflict
        | PersistenceError::StaleGeneration
        | PersistenceError::StaleAttempt
        | PersistenceError::HostBindingConflict
        | PersistenceError::ProfileBindingConflict
        | PersistenceError::ScopeMismatch
        | PersistenceError::ExpiredApproval
        | PersistenceError::DuplicateSubmission
        | PersistenceError::DuplicateEvent { .. }
        | PersistenceError::OutOfOrderEvent { .. }
        | PersistenceError::DuplicateDecision
        | PersistenceError::InvalidRecord { .. } => PersistenceError::MigrationFailed {
            from,
            to,
            code: sqlite_extended_code(err),
        },
    }
}

fn read_bound_host(conn: &Connection) -> Result<Option<ExecutionHost>, PersistenceError> {
    let row: Option<(Option<String>, Option<String>)> = conn
        .query_row(
            "SELECT bound_host_kind, bound_host_distro FROM store_metadata WHERE singleton = 1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(|err| classify_sqlite_error("read_metadata", &err))?;
    match row {
        Some((Some(kind), Some(distro))) => columns_to_host(&kind, &distro).map(Some),
        Some((None, None)) => Ok(None),
        Some(_) | None => Err(PersistenceError::Corruption {
            stage: "store_metadata",
        }),
    }
}

fn verify_host_binding_readonly(
    conn: &Connection,
    requested: Option<&ExecutionHost>,
) -> Result<Option<ExecutionHost>, PersistenceError> {
    let existing = read_bound_host(conn)?;
    if let (Some(bound), Some(req)) = (&existing, requested)
        && bound != req
    {
        return Err(PersistenceError::HostBindingConflict);
    }
    Ok(existing)
}

fn verify_and_persist_host_binding(
    conn: &mut Connection,
    requested: Option<&ExecutionHost>,
) -> Result<Option<ExecutionHost>, PersistenceError> {
    let existing = read_bound_host(conn)?;
    match (existing, requested) {
        (Some(bound), Some(req)) if &bound != req => Err(PersistenceError::HostBindingConflict),
        (Some(bound), _) => Ok(Some(bound)),
        (None, None) => Ok(None),
        (None, Some(req)) => {
            let (kind, distro) = host_to_columns(req);
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(|err| classify_sqlite_error("bind_host", &err))?;
            let foreign_count: i64 = tx
                .query_row(
                    "SELECT COUNT(*) FROM conversations WHERE host_kind != ?1 OR host_distro != ?2",
                    params![kind, distro],
                    |row| row.get(0),
                )
                .map_err(|err| classify_sqlite_error("bind_host", &err))?;
            if foreign_count > 0 {
                return Err(PersistenceError::HostBindingConflict);
            }
            let _ = tx
                .execute(
                    "UPDATE store_metadata SET bound_host_kind = ?1, bound_host_distro = ?2 WHERE singleton = 1",
                    params![kind, distro],
                )
                .map_err(|err| classify_sqlite_error("bind_host", &err))?;
            tx.commit()
                .map_err(|err| classify_sqlite_error("bind_host", &err))?;
            Ok(Some(req.clone()))
        }
    }
}
