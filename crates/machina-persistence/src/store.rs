//! SQLite-backed session journal store with single-writer fencing and crash recovery.

use crate::{
    codec::{
        decode_event, decode_intent, delivery_state_label, encode_event, encode_intent,
        host_kind_label, host_to_columns, send_mode_label,
    },
    error::{PersistenceError, classify_open_error, classify_sqlite_error},
    model::{
        DeliveryState, IntentReceipt, JournalEvent, JournalIntent, JournalOffset, JournalPage,
        ProfileBinding, RecordPayload, SendMode, StoreConfig, StoreDiagnostic, StoredRecord,
        TurnUpdate, WriterGeneration, WriterLease,
    },
    recovery::{RecoveredConversation, recover_records},
    schema::initialize_connection,
};
use machina_domain::session::{
    AttachmentId, AttemptId, Conversation, EventOrder, ExecutionHost, SessionScope, Turn,
};
use rusqlite::{
    Connection, OpenFlags, OptionalExtension, Transaction, TransactionBehavior, params,
};
use std::{num::NonZeroU32, path::Path, sync::Mutex};

/// Durable SQLite session journal store owned by the execution host.
pub struct SessionJournalStore {
    conn: Mutex<Connection>,
    config: StoreConfig,
    bound_host: Option<ExecutionHost>,
}

const _: fn() = || {
    fn assert_send_sync<T: Send + Sync>() {}
    assert_send_sync::<SessionJournalStore>();
};

impl SessionJournalStore {
    /// Opens or initializes a WAL-backed SQLite journal database at `path`.
    pub fn open(path: impl AsRef<Path>, config: StoreConfig) -> Result<Self, PersistenceError> {
        let flags = if config.read_only {
            OpenFlags::SQLITE_OPEN_READ_ONLY
                | OpenFlags::SQLITE_OPEN_URI
                | OpenFlags::SQLITE_OPEN_NO_MUTEX
        } else {
            OpenFlags::SQLITE_OPEN_READ_WRITE
                | OpenFlags::SQLITE_OPEN_CREATE
                | OpenFlags::SQLITE_OPEN_URI
                | OpenFlags::SQLITE_OPEN_NO_MUTEX
        };
        let mut conn =
            Connection::open_with_flags(path, flags).map_err(|err| classify_open_error(&err))?;
        let bound_host = initialize_connection(&mut conn, &config, false)?;
        Ok(Self {
            conn: Mutex::new(conn),
            config,
            bound_host,
        })
    }

    /// Opens an isolated in-memory journal database for tests.
    pub fn open_in_memory(config: StoreConfig) -> Result<Self, PersistenceError> {
        let mut conn = Connection::open_in_memory().map_err(|err| classify_open_error(&err))?;
        let bound_host = initialize_connection(&mut conn, &config, true)?;
        Ok(Self {
            conn: Mutex::new(conn),
            config,
            bound_host,
        })
    }

    pub fn schema_version(&self) -> Result<u32, PersistenceError> {
        let conn = self.lock()?;
        conn.pragma_query_value(None, "user_version", |row| row.get(0))
            .map_err(|err| classify_sqlite_error("user_version", &err))
    }

    pub fn bound_host(&self) -> Option<&ExecutionHost> {
        self.bound_host.as_ref()
    }

    /// Binds a host- and provider-scoped numeric profile handle to an opaque key.
    pub fn bind_profile(&self, binding: &ProfileBinding) -> Result<(), PersistenceError> {
        self.check_host(&binding.host)?;
        let (kind, distro) = host_to_columns(&binding.host);
        let provider = binding.provider.as_str();
        let profile = i64::from(binding.profile.0.get());
        let mut conn = self.lock()?;
        let tx = begin_immediate(&mut conn, "bind_profile")?;
        let existing: Option<String> = tx
            .query_row(
                "SELECT binding_key FROM profile_bindings
                 WHERE host_kind = ?1 AND host_distro = ?2 AND provider_id = ?3 AND profile_id = ?4",
                params![kind, distro, provider, profile],
                |row| row.get(0),
            )
            .optional()
            .map_err(|err| classify_sqlite_error("bind_profile", &err))?;
        match existing {
            Some(key) if key != binding.binding_key.as_str() => {
                return Err(PersistenceError::ProfileBindingConflict);
            }
            Some(_) => {
                let _ = tx
                    .execute(
                        "UPDATE profile_bindings SET display_alias = ?5
                         WHERE host_kind = ?1 AND host_distro = ?2 AND provider_id = ?3 AND profile_id = ?4",
                        params![kind, distro, provider, profile, binding.display_alias],
                    )
                    .map_err(|err| classify_sqlite_error("bind_profile", &err))?;
            }
            None => {
                let _ = tx
                    .execute(
                        "INSERT INTO profile_bindings
                         (host_kind, host_distro, provider_id, profile_id, binding_key, display_alias)
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                        params![
                            kind,
                            distro,
                            provider,
                            profile,
                            binding.binding_key.as_str(),
                            binding.display_alias
                        ],
                    )
                    .map_err(|err| classify_sqlite_error("bind_profile", &err))?;
            }
        }
        tx.commit()
            .map_err(|err| classify_sqlite_error("bind_profile", &err))
    }

    /// Acquires writer ownership only when no other active writer holds the conversation.
    pub fn claim_exclusive(&self, owner: &SessionScope) -> Result<WriterLease, PersistenceError> {
        self.claim(owner, false)
    }

    /// Fences any previous writer, expires its pending approvals and acquires a fresh generation.
    pub fn claim_takeover(&self, owner: &SessionScope) -> Result<WriterLease, PersistenceError> {
        self.claim(owner, true)
    }

    fn claim(&self, owner: &SessionScope, takeover: bool) -> Result<WriterLease, PersistenceError> {
        self.check_host(&owner.conversation.host)?;
        let mut conn = self.lock()?;
        let tx = begin_immediate(&mut conn, "claim")?;
        let conversation_id = ensure_conversation(&tx, &owner.conversation)?;
        let (generation, active_attempt): (i64, Option<String>) = tx
            .query_row(
                "SELECT writer_generation, active_attempt_id FROM conversations WHERE id = ?1",
                params![conversation_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .map_err(|err| classify_sqlite_error("claim", &err))?;
        let attempt_exists: Option<i64> = tx
            .query_row(
                "SELECT 1 FROM conversation_attempts WHERE conversation_id = ?1 AND attempt_id = ?2",
                params![conversation_id, owner.attempt.as_str()],
                |row| row.get(0),
            )
            .optional()
            .map_err(|err| classify_sqlite_error("claim", &err))?;
        if attempt_exists.is_some() {
            return Err(PersistenceError::StaleAttempt);
        }
        if let Some(prev_attempt) = active_attempt {
            if !takeover {
                return Err(PersistenceError::WriterConflict);
            }
            let _ = tx
                .execute(
                    "UPDATE conversation_attempts SET status = 'superseded'
                     WHERE conversation_id = ?1 AND attempt_id = ?2",
                    params![conversation_id, prev_attempt],
                )
                .map_err(|err| classify_sqlite_error("claim", &err))?;
            let _ = tx
                .execute(
                    "UPDATE pending_requests SET state = 'expired'
                     WHERE conversation_id = ?1 AND state = 'pending'",
                    params![conversation_id],
                )
                .map_err(|err| classify_sqlite_error("claim", &err))?;
        }
        let next_gen = generation
            .checked_add(1)
            .ok_or(PersistenceError::InvalidRecord {
                reason: "writer generation overflow",
            })?;
        let _ = tx
            .execute(
                "INSERT INTO conversation_attempts (conversation_id, attempt_id, generation, status, last_event_seq)
                 VALUES (?1, ?2, ?3, 'active', 0)",
                params![conversation_id, owner.attempt.as_str(), next_gen],
            )
            .map_err(|err| classify_sqlite_error("claim", &err))?;
        let _ = tx
            .execute(
                "UPDATE conversations SET writer_generation = ?2, active_attempt_id = ?3 WHERE id = ?1",
                params![conversation_id, next_gen, owner.attempt.as_str()],
            )
            .map_err(|err| classify_sqlite_error("claim", &err))?;
        tx.commit()
            .map_err(|err| classify_sqlite_error("claim", &err))?;
        let gen_u64 = u64::try_from(next_gen).map_err(|_| PersistenceError::Corruption {
            stage: "writer_generation",
        })?;
        Ok(WriterLease::new(owner.clone(), WriterGeneration(gen_u64)))
    }

    /// Commits an intent durably before dispatch. Returns a receipt only after commit succeeds.
    pub fn commit_intent(
        &self,
        lease: &WriterLease,
        scope: &SessionScope,
        intent: &JournalIntent,
    ) -> Result<IntentReceipt, PersistenceError> {
        self.check_host(&scope.conversation.host)?;
        check_scope_matches_lease(lease, scope)?;
        let payload = encode_intent(intent)?;
        let mut conn = self.lock()?;
        let tx = begin_immediate(&mut conn, "commit_intent")?;
        let (conversation_id, last_offset) = verify_active_lease(&tx, lease)?;
        let next_offset = next_positive_i64(last_offset, "journal offset overflow")?;
        let submission =
            apply_intent_side_effects(&tx, conversation_id, lease.attempt(), next_offset, intent)?;
        let _ = tx
            .execute(
                "INSERT INTO journal_records
                 (conversation_id, journal_offset, attempt_id, record_kind, event_sequence, payload_json)
                 VALUES (?1, ?2, ?3, 'intent', NULL, ?4)",
                params![conversation_id, next_offset, lease.attempt().as_str(), payload],
            )
            .map_err(|err| classify_sqlite_error("commit_intent", &err))?;
        let _ = tx
            .execute(
                "UPDATE conversations SET last_offset = ?2 WHERE id = ?1",
                params![conversation_id, next_offset],
            )
            .map_err(|err| classify_sqlite_error("commit_intent", &err))?;
        tx.commit()
            .map_err(|err| classify_sqlite_error("commit_intent", &err))?;
        let offset_u64 = u64::try_from(next_offset).map_err(|_| PersistenceError::Corruption {
            stage: "journal_offset",
        })?;
        Ok(IntentReceipt::new(
            scope.clone(),
            lease.generation(),
            JournalOffset(offset_u64),
            submission,
        ))
    }

    /// Appends a strictly sequenced event for the active writer lease.
    pub fn append_event(
        &self,
        lease: &WriterLease,
        scope: &SessionScope,
        sequence: EventOrder,
        event: &JournalEvent,
    ) -> Result<JournalOffset, PersistenceError> {
        self.check_host(&scope.conversation.host)?;
        check_scope_matches_lease(lease, scope)?;
        let payload = encode_event(event)?;
        let mut conn = self.lock()?;
        let tx = begin_immediate(&mut conn, "append_event")?;
        let (conversation_id, last_offset) = verify_active_lease(&tx, lease)?;
        let last_seq_i64: i64 = tx
            .query_row(
                "SELECT last_event_seq FROM conversation_attempts
                 WHERE conversation_id = ?1 AND attempt_id = ?2",
                params![conversation_id, lease.attempt().as_str()],
                |row| row.get(0),
            )
            .map_err(|err| classify_sqlite_error("append_event", &err))?;
        let last_seq = u32::try_from(last_seq_i64).map_err(|_| PersistenceError::Corruption {
            stage: "event_sequence",
        })?;
        let expected = last_seq
            .checked_add(1)
            .ok_or(PersistenceError::InvalidRecord {
                reason: "event sequence overflow",
            })?;
        let got = sequence.0.get();
        if got <= last_seq {
            return Err(PersistenceError::DuplicateEvent { expected, got });
        }
        if got > expected {
            return Err(PersistenceError::OutOfOrderEvent { expected, got });
        }
        let next_offset = next_positive_i64(last_offset, "journal offset overflow")?;
        apply_event_side_effects(&tx, conversation_id, lease.attempt(), next_offset, event)?;
        let _ = tx
            .execute(
                "INSERT INTO journal_records
                 (conversation_id, journal_offset, attempt_id, record_kind, event_sequence, payload_json)
                 VALUES (?1, ?2, ?3, 'event', ?4, ?5)",
                params![
                    conversation_id,
                    next_offset,
                    lease.attempt().as_str(),
                    i64::from(got),
                    payload
                ],
            )
            .map_err(|err| classify_sqlite_error("append_event", &err))?;
        let _ = tx
            .execute(
                "UPDATE conversation_attempts SET last_event_seq = ?3
                 WHERE conversation_id = ?1 AND attempt_id = ?2",
                params![conversation_id, lease.attempt().as_str(), i64::from(got)],
            )
            .map_err(|err| classify_sqlite_error("append_event", &err))?;
        let _ = tx
            .execute(
                "UPDATE conversations SET last_offset = ?2 WHERE id = ?1",
                params![conversation_id, next_offset],
            )
            .map_err(|err| classify_sqlite_error("append_event", &err))?;
        tx.commit()
            .map_err(|err| classify_sqlite_error("append_event", &err))?;
        let offset_u64 = u64::try_from(next_offset).map_err(|_| PersistenceError::Corruption {
            stage: "journal_offset",
        })?;
        Ok(JournalOffset(offset_u64))
    }

    /// Atomically rotates an active writer lease to a fresh attempt on the same conversation.
    /// Rejects stale or reused attempts without releasing or modifying the active lease.
    pub fn rotate_lease(
        &self,
        current: &WriterLease,
        next_owner: &SessionScope,
    ) -> Result<WriterLease, PersistenceError> {
        self.check_host(&next_owner.conversation.host)?;
        check_conversation_matches_lease(current, next_owner)?;
        let mut conn = self.lock()?;
        let tx = begin_immediate(&mut conn, "rotate_lease")?;
        let (conversation_id, _) = verify_active_lease(&tx, current)?;
        let attempt_exists: Option<i64> = tx
            .query_row(
                "SELECT 1 FROM conversation_attempts WHERE conversation_id = ?1 AND attempt_id = ?2",
                params![conversation_id, next_owner.attempt.as_str()],
                |row| row.get(0),
            )
            .optional()
            .map_err(|err| classify_sqlite_error("rotate_lease", &err))?;
        if attempt_exists.is_some() {
            return Err(PersistenceError::StaleAttempt);
        }
        let current_gen =
            i64::try_from(current.generation().0).map_err(|_| PersistenceError::StaleGeneration)?;
        let next_gen = current_gen
            .checked_add(1)
            .ok_or(PersistenceError::InvalidRecord {
                reason: "writer generation overflow",
            })?;
        let _ = tx
            .execute(
                "UPDATE conversation_attempts SET status = 'released'
                 WHERE conversation_id = ?1 AND attempt_id = ?2",
                params![conversation_id, current.attempt().as_str()],
            )
            .map_err(|err| classify_sqlite_error("rotate_lease", &err))?;
        let _ = tx
            .execute(
                "UPDATE pending_requests SET state = 'expired'
                 WHERE conversation_id = ?1 AND attempt_id = ?2 AND state = 'pending'",
                params![conversation_id, current.attempt().as_str()],
            )
            .map_err(|err| classify_sqlite_error("rotate_lease", &err))?;
        let _ = tx
            .execute(
                "INSERT INTO conversation_attempts (conversation_id, attempt_id, generation, status, last_event_seq)
                 VALUES (?1, ?2, ?3, 'active', 0)",
                params![conversation_id, next_owner.attempt.as_str(), next_gen],
            )
            .map_err(|err| classify_sqlite_error("rotate_lease", &err))?;
        let _ = tx
            .execute(
                "UPDATE conversations SET writer_generation = ?2, active_attempt_id = ?3 WHERE id = ?1",
                params![conversation_id, next_gen, next_owner.attempt.as_str()],
            )
            .map_err(|err| classify_sqlite_error("rotate_lease", &err))?;
        tx.commit()
            .map_err(|err| classify_sqlite_error("rotate_lease", &err))?;
        let gen_u64 = u64::try_from(next_gen).map_err(|_| PersistenceError::Corruption {
            stage: "writer_generation",
        })?;
        Ok(WriterLease::new(
            next_owner.clone(),
            WriterGeneration(gen_u64),
        ))
    }

    /// Releases an active lease and expires its still-pending requests.
    pub fn release(&self, lease: WriterLease) -> Result<(), PersistenceError> {
        self.check_host(&lease.owner().conversation.host)?;
        let mut conn = self.lock()?;
        let tx = begin_immediate(&mut conn, "release")?;
        let (conversation_id, _) = verify_active_lease(&tx, &lease)?;
        let _ = tx
            .execute(
                "UPDATE conversation_attempts SET status = 'released'
                 WHERE conversation_id = ?1 AND attempt_id = ?2",
                params![conversation_id, lease.attempt().as_str()],
            )
            .map_err(|err| classify_sqlite_error("release", &err))?;
        let _ = tx
            .execute(
                "UPDATE pending_requests SET state = 'expired'
                 WHERE conversation_id = ?1 AND attempt_id = ?2 AND state = 'pending'",
                params![conversation_id, lease.attempt().as_str()],
            )
            .map_err(|err| classify_sqlite_error("release", &err))?;
        let _ = tx
            .execute(
                "UPDATE conversations SET active_attempt_id = NULL WHERE id = ?1",
                params![conversation_id],
            )
            .map_err(|err| classify_sqlite_error("release", &err))?;
        tx.commit()
            .map_err(|err| classify_sqlite_error("release", &err))
    }

    /// Reads at most `min(limit, config.max_page_size)` records strictly after `after`.
    pub fn read_page(
        &self,
        conversation: &Conversation,
        after: JournalOffset,
        limit: u32,
    ) -> Result<JournalPage, PersistenceError> {
        self.check_host(&conversation.host)?;
        let after_i64 = i64::try_from(after.0).map_err(|_| PersistenceError::InvalidRecord {
            reason: "offset exceeds signed 64-bit range",
        })?;
        let effective_limit = limit.min(self.config.effective_max_page_size());
        let conn = self.lock()?;
        let Some(conversation_id) = find_conversation_id(&conn, conversation)? else {
            return Ok(JournalPage {
                records: Vec::new(),
                next_offset: after,
                has_more: false,
            });
        };
        if effective_limit == 0 {
            let exists: Option<i64> = conn
                .query_row(
                    "SELECT 1 FROM journal_records
                     WHERE conversation_id = ?1 AND journal_offset > ?2 LIMIT 1",
                    params![conversation_id, after_i64],
                    |row| row.get(0),
                )
                .optional()
                .map_err(|err| classify_sqlite_error("read_page", &err))?;
            return Ok(JournalPage {
                records: Vec::new(),
                next_offset: after,
                has_more: exists.is_some(),
            });
        }
        let fetch_limit = i64::from(effective_limit) + 1;
        let mut stmt = conn
            .prepare(
                "SELECT journal_offset, attempt_id, record_kind, event_sequence, payload_json
                 FROM journal_records
                 WHERE conversation_id = ?1 AND journal_offset > ?2
                 ORDER BY journal_offset ASC
                 LIMIT ?3",
            )
            .map_err(|err| classify_sqlite_error("read_page", &err))?;
        let mut rows = stmt
            .query(params![conversation_id, after_i64, fetch_limit])
            .map_err(|err| classify_sqlite_error("read_page", &err))?;
        let mut records = Vec::new();
        while let Some(row) = rows
            .next()
            .map_err(|err| classify_sqlite_error("read_page", &err))?
        {
            records.push(decode_row(conversation, row)?);
        }
        let limit_usize = usize::try_from(effective_limit).unwrap_or(usize::MAX);
        let has_more = records.len() > limit_usize;
        if has_more {
            records.truncate(limit_usize);
        }
        let next_offset = records.last().map_or(after, |r| r.offset);
        Ok(JournalPage {
            records,
            next_offset,
            has_more,
        })
    }

    /// Paginates through all stored records and reconstructs non-actionable recovery state.
    pub fn recover_conversation(
        &self,
        conversation: &Conversation,
    ) -> Result<RecoveredConversation, PersistenceError> {
        let mut all = Vec::new();
        let mut cursor = JournalOffset(0);
        let page_size = self.config.effective_max_page_size();
        loop {
            let page = self.read_page(conversation, cursor, page_size)?;
            if page.records.is_empty() {
                break;
            }
            cursor = page.next_offset;
            all.extend(page.records);
            if !page.has_more {
                break;
            }
        }
        Ok(recover_records(conversation.clone(), &all))
    }

    /// Returns the latest persisted composer draft for `conversation`, or empty if unset.
    pub fn current_draft(&self, conversation: &Conversation) -> Result<String, PersistenceError> {
        self.check_host(&conversation.host)?;
        let conn = self.lock()?;
        let Some(conversation_id) = find_conversation_id(&conn, conversation)? else {
            return Ok(String::new());
        };
        let draft: Option<String> = conn
            .query_row(
                "SELECT draft_text FROM conversation_drafts WHERE conversation_id = ?1",
                params![conversation_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(|err| classify_sqlite_error("current_draft", &err))?;
        Ok(draft.unwrap_or_default())
    }

    /// Returns aggregate numeric counts without reading message bodies or account identifiers.
    pub fn diagnostic_summary(&self) -> Result<StoreDiagnostic, PersistenceError> {
        let conn = self.lock()?;
        let schema_version: u32 = conn
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .map_err(|err| classify_sqlite_error("diagnostic_summary", &err))?;
        let count_query = |sql: &str| -> Result<u64, PersistenceError> {
            let raw: i64 = conn
                .query_row(sql, [], |row| row.get(0))
                .map_err(|err| classify_sqlite_error("diagnostic_summary", &err))?;
            u64::try_from(raw).map_err(|_| PersistenceError::Corruption {
                stage: "diagnostic_summary",
            })
        };
        Ok(StoreDiagnostic {
            schema_version,
            bound_host_kind: self.bound_host.as_ref().map(host_kind_label),
            conversation_count: count_query("SELECT COUNT(*) FROM conversations")?,
            total_record_count: count_query("SELECT COUNT(*) FROM journal_records")?,
            unconfirmed_submission_count: count_query(
                "SELECT COUNT(*) FROM submissions WHERE delivery_state = 'unconfirmed'",
            )?,
            queued_submission_count: count_query(
                "SELECT COUNT(*) FROM submissions WHERE delivery_state = 'queued'",
            )?,
            expired_approval_count: count_query(
                "SELECT COUNT(*) FROM pending_requests WHERE state = 'expired'",
            )?,
        })
    }

    fn lock(&self) -> Result<std::sync::MutexGuard<'_, Connection>, PersistenceError> {
        self.conn.lock().map_err(|_| PersistenceError::StorageIo {
            operation: "lock",
            code: None,
        })
    }

    fn check_host(&self, host: &ExecutionHost) -> Result<(), PersistenceError> {
        if let Some(bound) = &self.bound_host
            && bound != host
        {
            return Err(PersistenceError::HostBindingConflict);
        }
        Ok(())
    }
}

fn begin_immediate<'a>(
    conn: &'a mut Connection,
    operation: &'static str,
) -> Result<Transaction<'a>, PersistenceError> {
    conn.transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|err| classify_sqlite_error(operation, &err))
}

fn check_conversation_matches_lease(
    lease: &WriterLease,
    scope: &SessionScope,
) -> Result<(), PersistenceError> {
    if scope.conversation.host != lease.owner().conversation.host {
        return Err(PersistenceError::HostBindingConflict);
    }
    if scope.conversation.profile != lease.owner().conversation.profile {
        return Err(PersistenceError::ProfileBindingConflict);
    }
    if scope.conversation != lease.owner().conversation {
        return Err(PersistenceError::ScopeMismatch);
    }
    Ok(())
}

fn check_scope_matches_lease(
    lease: &WriterLease,
    scope: &SessionScope,
) -> Result<(), PersistenceError> {
    check_conversation_matches_lease(lease, scope)?;
    if scope != lease.owner() {
        return Err(PersistenceError::ScopeMismatch);
    }
    Ok(())
}

fn ensure_conversation(
    tx: &Transaction<'_>,
    conversation: &Conversation,
) -> Result<i64, PersistenceError> {
    let (kind, distro) = host_to_columns(&conversation.host);
    let _ = tx
        .execute(
            "INSERT OR IGNORE INTO conversations
             (host_kind, host_distro, worktree_id, provider_id, profile_id, session_id)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                kind,
                distro,
                conversation.worktree.as_str(),
                conversation.provider.as_str(),
                i64::from(conversation.profile.0.get()),
                conversation.session.as_str()
            ],
        )
        .map_err(|err| classify_sqlite_error("ensure_conversation", &err))?;
    tx.query_row(
        "SELECT id FROM conversations
         WHERE host_kind = ?1 AND host_distro = ?2 AND worktree_id = ?3
           AND provider_id = ?4 AND profile_id = ?5 AND session_id = ?6",
        params![
            kind,
            distro,
            conversation.worktree.as_str(),
            conversation.provider.as_str(),
            i64::from(conversation.profile.0.get()),
            conversation.session.as_str()
        ],
        |row| row.get(0),
    )
    .map_err(|err| classify_sqlite_error("ensure_conversation", &err))
}

fn find_conversation_id(
    conn: &Connection,
    conversation: &Conversation,
) -> Result<Option<i64>, PersistenceError> {
    let (kind, distro) = host_to_columns(&conversation.host);
    conn.query_row(
        "SELECT id FROM conversations
         WHERE host_kind = ?1 AND host_distro = ?2 AND worktree_id = ?3
           AND provider_id = ?4 AND profile_id = ?5 AND session_id = ?6",
        params![
            kind,
            distro,
            conversation.worktree.as_str(),
            conversation.provider.as_str(),
            i64::from(conversation.profile.0.get()),
            conversation.session.as_str()
        ],
        |row| row.get(0),
    )
    .optional()
    .map_err(|err| classify_sqlite_error("find_conversation", &err))
}

fn verify_active_lease(
    tx: &Transaction<'_>,
    lease: &WriterLease,
) -> Result<(i64, i64), PersistenceError> {
    let conv = lease.conversation();
    let (kind, distro) = host_to_columns(&conv.host);
    let row: Option<(i64, i64, Option<String>, i64)> = tx
        .query_row(
            "SELECT id, writer_generation, active_attempt_id, last_offset FROM conversations
             WHERE host_kind = ?1 AND host_distro = ?2 AND worktree_id = ?3
               AND provider_id = ?4 AND profile_id = ?5 AND session_id = ?6",
            params![
                kind,
                distro,
                conv.worktree.as_str(),
                conv.provider.as_str(),
                i64::from(conv.profile.0.get()),
                conv.session.as_str()
            ],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()
        .map_err(|err| classify_sqlite_error("verify_lease", &err))?;
    let Some((conversation_id, current_gen, active_attempt, last_offset)) = row else {
        return Err(PersistenceError::StaleGeneration);
    };
    let expected_gen =
        i64::try_from(lease.generation().0).map_err(|_| PersistenceError::StaleGeneration)?;
    if current_gen != expected_gen || active_attempt.as_deref() != Some(lease.attempt().as_str()) {
        return Err(PersistenceError::StaleGeneration);
    }
    Ok((conversation_id, last_offset))
}

fn next_positive_i64(current: i64, reason: &'static str) -> Result<i64, PersistenceError> {
    current
        .checked_add(1)
        .ok_or(PersistenceError::InvalidRecord { reason })
}

fn apply_intent_side_effects(
    tx: &Transaction<'_>,
    conversation_id: i64,
    attempt: &AttemptId,
    offset: i64,
    intent: &JournalIntent,
) -> Result<Option<Turn>, PersistenceError> {
    match intent {
        JournalIntent::Submit {
            turn,
            mode,
            text,
            attachments,
        } => {
            apply_submit_intent(
                tx,
                conversation_id,
                attempt,
                offset,
                SubmitIntent {
                    turn,
                    mode: *mode,
                    text,
                    attachments,
                },
            )?;
            Ok(Some(turn.clone()))
        }
        JournalIntent::Permission {
            turn, request_id, ..
        } => {
            record_decision_intent(
                tx,
                conversation_id,
                attempt,
                request_id.as_str(),
                turn,
                "permission",
                offset,
            )?;
            Ok(None)
        }
        JournalIntent::Input {
            turn, request_id, ..
        } => {
            record_decision_intent(
                tx,
                conversation_id,
                attempt,
                request_id.as_str(),
                turn,
                "input",
                offset,
            )?;
            Ok(None)
        }
        JournalIntent::SaveDraft { text } => {
            let _ = tx
                .execute(
                    "INSERT INTO conversation_drafts (conversation_id, draft_text, updated_offset)
                     VALUES (?1, ?2, ?3)
                     ON CONFLICT(conversation_id) DO UPDATE
                         SET draft_text = excluded.draft_text,
                             updated_offset = excluded.updated_offset",
                    params![conversation_id, text, offset],
                )
                .map_err(|err| classify_sqlite_error("save_draft", &err))?;
            Ok(None)
        }
        JournalIntent::Start { .. }
        | JournalIntent::Resume { .. }
        | JournalIntent::SelectModel { .. }
        | JournalIntent::Stop { .. } => Ok(None),
    }
}

struct SubmitIntent<'a> {
    turn: &'a Turn,
    mode: SendMode,
    text: &'a str,
    attachments: &'a [AttachmentId],
}

fn apply_submit_intent(
    tx: &Transaction<'_>,
    conversation_id: i64,
    attempt: &AttemptId,
    offset: i64,
    submit: SubmitIntent<'_>,
) -> Result<(), PersistenceError> {
    let existing: Option<(String, String, Option<String>, String, i64)> = tx
        .query_row(
            "SELECT send_mode, delivery_state, terminal_kind, turn_id, intent_offset
             FROM submissions
             WHERE conversation_id = ?1 AND submission_id = ?2",
            params![conversation_id, submit.turn.submission.as_str()],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                ))
            },
        )
        .optional()
        .map_err(|err| classify_sqlite_error("submit_check", &err))?;

    if let Some(row) = existing {
        return try_reuse_existing_submission(tx, conversation_id, attempt, offset, submit, row);
    }

    let initial_delivery = if submit.mode == SendMode::Queue {
        "queued"
    } else {
        "unconfirmed"
    };
    let _ = tx
        .execute(
            "INSERT INTO submissions
             (conversation_id, submission_id, turn_id, attempt_id, intent_offset, send_mode, delivery_state, terminal_kind)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, NULL)",
            params![
                conversation_id,
                submit.turn.submission.as_str(),
                submit.turn.turn.as_str(),
                attempt.as_str(),
                offset,
                send_mode_label(submit.mode),
                initial_delivery
            ],
        )
        .map_err(|err| classify_sqlite_error("submit_insert", &err))?;
    Ok(())
}

fn try_reuse_existing_submission(
    tx: &Transaction<'_>,
    conversation_id: i64,
    attempt: &AttemptId,
    offset: i64,
    submit: SubmitIntent<'_>,
    existing: (String, String, Option<String>, String, i64),
) -> Result<(), PersistenceError> {
    let (send_mode, delivery_state, terminal_kind, stored_turn_id, stored_offset) = existing;
    let is_queue_promotion = send_mode == "queue" && delivery_state == "queued";
    let is_not_sent_retry = send_mode == "send" && delivery_state == "not_sent";
    let can_reuse = submit.mode == SendMode::Send
        && terminal_kind.is_none()
        && stored_turn_id == submit.turn.turn.as_str()
        && (is_queue_promotion || is_not_sent_retry);
    if !can_reuse {
        return Err(PersistenceError::DuplicateSubmission);
    }
    let expected_orig_mode = if is_queue_promotion {
        SendMode::Queue
    } else {
        SendMode::Send
    };
    let payload_json: String = tx
        .query_row(
            "SELECT payload_json FROM journal_records
             WHERE conversation_id = ?1 AND journal_offset = ?2",
            params![conversation_id, stored_offset],
            |row| row.get(0),
        )
        .map_err(|err| classify_sqlite_error("submit_promote_load", &err))?;
    let JournalIntent::Submit {
        turn: orig_turn,
        mode: orig_mode,
        text: orig_text,
        attachments: orig_attachments,
    } = decode_intent(&payload_json)?
    else {
        return Err(PersistenceError::DuplicateSubmission);
    };
    if orig_mode != expected_orig_mode
        || &orig_turn != submit.turn
        || orig_text != submit.text
        || orig_attachments.as_slice() != submit.attachments
    {
        return Err(PersistenceError::DuplicateSubmission);
    }
    let updated = tx
        .execute(
            "UPDATE submissions
             SET attempt_id = ?3, intent_offset = ?4, send_mode = 'send', delivery_state = 'unconfirmed'
             WHERE conversation_id = ?1 AND submission_id = ?2
               AND send_mode = ?5 AND delivery_state = ?6 AND terminal_kind IS NULL",
            params![
                conversation_id,
                submit.turn.submission.as_str(),
                attempt.as_str(),
                offset,
                send_mode,
                delivery_state
            ],
        )
        .map_err(|err| classify_sqlite_error("submit_promote", &err))?;
    if updated != 1 {
        return Err(PersistenceError::DuplicateSubmission);
    }
    Ok(())
}

fn record_decision_intent(
    tx: &Transaction<'_>,
    conversation_id: i64,
    attempt: &AttemptId,
    request_id: &str,
    turn: &Turn,
    expected_kind: &str,
    offset: i64,
) -> Result<(), PersistenceError> {
    let row: Option<(String, String, String, String, Option<i64>)> = tx
        .query_row(
            "SELECT turn_id, submission_id, request_kind, state, decision_intent_offset
             FROM pending_requests
             WHERE conversation_id = ?1 AND attempt_id = ?2 AND request_id = ?3",
            params![conversation_id, attempt.as_str(), request_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )
        .optional()
        .map_err(|err| classify_sqlite_error("decision_check", &err))?;
    let Some((turn_id, submission_id, kind, state, decision_offset)) = row else {
        return Err(PersistenceError::ExpiredApproval);
    };
    if turn_id != turn.turn.as_str()
        || submission_id != turn.submission.as_str()
        || kind != expected_kind
        || state != "pending"
    {
        return Err(PersistenceError::ExpiredApproval);
    }
    if decision_offset.is_some() {
        return Err(PersistenceError::DuplicateDecision);
    }
    let _ = tx
        .execute(
            "UPDATE pending_requests SET decision_intent_offset = ?4
             WHERE conversation_id = ?1 AND attempt_id = ?2 AND request_id = ?3",
            params![conversation_id, attempt.as_str(), request_id, offset],
        )
        .map_err(|err| classify_sqlite_error("decision_update", &err))?;
    Ok(())
}

fn apply_event_side_effects(
    tx: &Transaction<'_>,
    conversation_id: i64,
    attempt: &AttemptId,
    offset: i64,
    event: &JournalEvent,
) -> Result<(), PersistenceError> {
    let JournalEvent::Turn { turn, update } = event else {
        return Ok(());
    };
    match update {
        TurnUpdate::Delivery { state } => {
            update_delivery_state(tx, conversation_id, turn, *state)?;
        }
        TurnUpdate::PermissionRequested { request_id, .. } => {
            promote_acknowledged(tx, conversation_id, turn)?;
            insert_pending_request(
                tx,
                conversation_id,
                attempt,
                request_id.as_str(),
                turn,
                "permission",
            )?;
        }
        TurnUpdate::PermissionResolved { request_id, .. } => {
            promote_acknowledged(tx, conversation_id, turn)?;
            resolve_pending_request(
                tx,
                conversation_id,
                attempt,
                request_id.as_str(),
                turn,
                "permission",
                offset,
            )?;
        }
        TurnUpdate::InputRequested { request_id, .. } => {
            promote_acknowledged(tx, conversation_id, turn)?;
            insert_pending_request(
                tx,
                conversation_id,
                attempt,
                request_id.as_str(),
                turn,
                "input",
            )?;
        }
        TurnUpdate::InputResolved { request_id } => {
            promote_acknowledged(tx, conversation_id, turn)?;
            resolve_pending_request(
                tx,
                conversation_id,
                attempt,
                request_id.as_str(),
                turn,
                "input",
                offset,
            )?;
        }
        TurnUpdate::Text { .. }
        | TurnUpdate::Tool { .. }
        | TurnUpdate::Diff { .. }
        | TurnUpdate::Plan { .. }
        | TurnUpdate::Context { .. }
        | TurnUpdate::ChildWork { .. } => {
            promote_acknowledged(tx, conversation_id, turn)?;
        }
        TurnUpdate::Completed { .. } => {
            promote_acknowledged(tx, conversation_id, turn)?;
            let _ = tx
                .execute(
                    "UPDATE submissions SET terminal_kind = 'completed'
                     WHERE conversation_id = ?1 AND submission_id = ?2",
                    params![conversation_id, turn.submission.as_str()],
                )
                .map_err(|err| classify_sqlite_error("submission_complete", &err))?;
        }
        TurnUpdate::Failed { .. } => {
            let _ = tx
                .execute(
                    "UPDATE submissions SET terminal_kind = 'failed'
                     WHERE conversation_id = ?1 AND submission_id = ?2",
                    params![conversation_id, turn.submission.as_str()],
                )
                .map_err(|err| classify_sqlite_error("submission_failed", &err))?;
        }
    }
    Ok(())
}

fn update_delivery_state(
    tx: &Transaction<'_>,
    conversation_id: i64,
    turn: &Turn,
    state: DeliveryState,
) -> Result<(), PersistenceError> {
    if state == DeliveryState::Acknowledged {
        promote_acknowledged(tx, conversation_id, turn)?;
    } else {
        let _ = tx
            .execute(
                "UPDATE submissions SET delivery_state = ?3
                 WHERE conversation_id = ?1 AND submission_id = ?2
                   AND delivery_state != 'acknowledged'",
                params![
                    conversation_id,
                    turn.submission.as_str(),
                    delivery_state_label(state)
                ],
            )
            .map_err(|err| classify_sqlite_error("submission_delivery", &err))?;
    }
    Ok(())
}

fn promote_acknowledged(
    tx: &Transaction<'_>,
    conversation_id: i64,
    turn: &Turn,
) -> Result<(), PersistenceError> {
    let _ = tx
        .execute(
            "UPDATE submissions SET delivery_state = 'acknowledged'
             WHERE conversation_id = ?1 AND submission_id = ?2",
            params![conversation_id, turn.submission.as_str()],
        )
        .map_err(|err| classify_sqlite_error("submission_ack", &err))?;
    Ok(())
}

fn insert_pending_request(
    tx: &Transaction<'_>,
    conversation_id: i64,
    attempt: &AttemptId,
    request_id: &str,
    turn: &Turn,
    kind: &str,
) -> Result<(), PersistenceError> {
    let exists: Option<i64> = tx
        .query_row(
            "SELECT 1 FROM pending_requests
             WHERE conversation_id = ?1 AND attempt_id = ?2 AND request_id = ?3",
            params![conversation_id, attempt.as_str(), request_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|err| classify_sqlite_error("request_insert_check", &err))?;
    if exists.is_some() {
        return Err(PersistenceError::DuplicateDecision);
    }
    let _ = tx
        .execute(
            "INSERT INTO pending_requests
             (conversation_id, attempt_id, request_id, turn_id, submission_id, request_kind, state, decision_intent_offset, resolved_offset)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'pending', NULL, NULL)",
            params![
                conversation_id,
                attempt.as_str(),
                request_id,
                turn.turn.as_str(),
                turn.submission.as_str(),
                kind
            ],
        )
        .map_err(|err| classify_sqlite_error("request_insert", &err))?;
    Ok(())
}

fn resolve_pending_request(
    tx: &Transaction<'_>,
    conversation_id: i64,
    attempt: &AttemptId,
    request_id: &str,
    turn: &Turn,
    expected_kind: &str,
    offset: i64,
) -> Result<(), PersistenceError> {
    let row: Option<(String, String, String, String)> = tx
        .query_row(
            "SELECT turn_id, submission_id, request_kind, state
             FROM pending_requests
             WHERE conversation_id = ?1 AND attempt_id = ?2 AND request_id = ?3",
            params![conversation_id, attempt.as_str(), request_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()
        .map_err(|err| classify_sqlite_error("request_resolve_check", &err))?;
    let Some((turn_id, submission_id, kind, state)) = row else {
        return Err(PersistenceError::ExpiredApproval);
    };
    if turn_id != turn.turn.as_str()
        || submission_id != turn.submission.as_str()
        || kind != expected_kind
        || state == "expired"
    {
        return Err(PersistenceError::ExpiredApproval);
    }
    if state == "resolved" {
        return Err(PersistenceError::DuplicateDecision);
    }
    let _ = tx
        .execute(
            "UPDATE pending_requests SET state = 'resolved', resolved_offset = ?4
             WHERE conversation_id = ?1 AND attempt_id = ?2 AND request_id = ?3",
            params![conversation_id, attempt.as_str(), request_id, offset],
        )
        .map_err(|err| classify_sqlite_error("request_resolve", &err))?;
    Ok(())
}

fn decode_row(
    conversation: &Conversation,
    row: &rusqlite::Row<'_>,
) -> Result<StoredRecord, PersistenceError> {
    let raw_offset: i64 = row
        .get(0)
        .map_err(|err| classify_sqlite_error("decode_row", &err))?;
    let offset_u64 = u64::try_from(raw_offset).map_err(|_| PersistenceError::Corruption {
        stage: "journal_offset",
    })?;
    let attempt_raw: String = row
        .get(1)
        .map_err(|err| classify_sqlite_error("decode_row", &err))?;
    let attempt = AttemptId::new(attempt_raw).map_err(|_| PersistenceError::Corruption {
        stage: "attempt_id",
    })?;
    let kind: String = row
        .get(2)
        .map_err(|err| classify_sqlite_error("decode_row", &err))?;
    let seq_raw: Option<i64> = row
        .get(3)
        .map_err(|err| classify_sqlite_error("decode_row", &err))?;
    let payload_raw: String = row
        .get(4)
        .map_err(|err| classify_sqlite_error("decode_row", &err))?;
    let payload = match (kind.as_str(), seq_raw) {
        ("intent", None) => RecordPayload::Intent(decode_intent(&payload_raw)?),
        ("event", Some(seq_i64)) => {
            let seq_u32 = u32::try_from(seq_i64).map_err(|_| PersistenceError::Corruption {
                stage: "event_sequence",
            })?;
            let seq = NonZeroU32::new(seq_u32).ok_or(PersistenceError::Corruption {
                stage: "event_sequence",
            })?;
            RecordPayload::Event {
                sequence: EventOrder(seq),
                event: decode_event(&payload_raw)?,
            }
        }
        _ => {
            return Err(PersistenceError::Corruption {
                stage: "record_kind",
            });
        }
    };
    Ok(StoredRecord {
        offset: JournalOffset(offset_u64),
        scope: SessionScope {
            conversation: conversation.clone(),
            attempt,
        },
        payload,
    })
}
