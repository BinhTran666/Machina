//! Daemon adapter bridging `SessionJournal` onto `machina-persistence`.

use super::{
    JournalOffset, JournalRecord, RecoverableJournal, SessionJournal,
    convert::{
        command_to_intent, event_to_db, journal_record_to_stored, map_persistence_error,
        stored_to_journal_record,
    },
};
use machina_domain::session::{
    Conversation, EventOrder as DomainEventOrder, ExecutionHost, SessionScope as Owner,
};
use machina_ipc_protocol::SessionError;
use machina_persistence::{
    JournalOffset as DbOffset, PersistenceError, RecoveredConversation, SessionJournalStore,
    StoreConfig, WriterLease, recover_records,
};
use std::{
    collections::HashMap,
    path::Path,
    sync::{Arc, Mutex},
};

/// Reconstructed conversation timeline suitable for a newly attached client.
pub type ReconstructedConversation = RecoveredConversation;

struct JournalInner {
    store: SessionJournalStore,
    leases: Mutex<HashMap<Conversation, WriterLease>>,
    exclusive: bool,
}

/// Async-safe daemon bridge implementing [`SessionJournal`] over SQLite.
#[derive(Clone)]
pub struct SqliteSessionJournal {
    inner: Arc<JournalInner>,
}

impl SqliteSessionJournal {
    /// Opens a journal requiring strict exclusive claims by default.
    /// Use [`RecoverableJournal::claim_recovery`] for explicit fencing takeover.
    pub fn open(path: impl AsRef<Path>) -> Result<Self, SessionError> {
        Self::open_with_config(path, StoreConfig::default())
    }

    /// Opens a journal pinned to a single execution host with strict exclusive claims.
    pub fn open_for_host(
        path: impl AsRef<Path>,
        host: ExecutionHost,
    ) -> Result<Self, SessionError> {
        Self::open_with_config(path, StoreConfig::for_host(host))
    }

    /// Opens a journal with explicit storage configuration and strict exclusive claims.
    pub fn open_with_config(
        path: impl AsRef<Path>,
        config: StoreConfig,
    ) -> Result<Self, SessionError> {
        let store = SessionJournalStore::open(path, config).map_err(map_persistence_error)?;
        Ok(Self::from_store(store, true))
    }

    /// Opens a journal requiring strict exclusive claims (rejects takeover of active writers).
    pub fn open_exclusive(
        path: impl AsRef<Path>,
        config: StoreConfig,
    ) -> Result<Self, SessionError> {
        Self::open_with_config(path, config)
    }

    fn from_store(store: SessionJournalStore, exclusive: bool) -> Self {
        Self {
            inner: Arc::new(JournalInner {
                store,
                leases: Mutex::new(HashMap::new()),
                exclusive,
            }),
        }
    }

    fn lookup_lease(&self, owner: &Owner) -> Result<WriterLease, SessionError> {
        let leases = self
            .inner
            .leases
            .lock()
            .map_err(|_| SessionError::Unavailable)?;
        let Some(lease) = leases.get(&owner.conversation) else {
            return Err(SessionError::Stale);
        };
        if lease.owner() != owner {
            return Err(SessionError::Stale);
        }
        Ok(lease.clone())
    }

    fn store_lease(&self, lease: WriterLease) -> Result<(), SessionError> {
        let mut leases = self
            .inner
            .leases
            .lock()
            .map_err(|_| SessionError::Unavailable)?;
        let should_insert = leases
            .get(lease.conversation())
            .is_none_or(|existing| lease.generation() >= existing.generation());
        if should_insert {
            leases.insert(lease.conversation().clone(), lease);
        }
        Ok(())
    }

    fn evict_lease_if_matches(&self, lease: &WriterLease) -> Result<(), SessionError> {
        let mut leases = self
            .inner
            .leases
            .lock()
            .map_err(|_| SessionError::Unavailable)?;
        if leases
            .get(lease.conversation())
            .is_some_and(|existing| existing.generation() == lease.generation())
        {
            leases.remove(lease.conversation());
        }
        Ok(())
    }
}

async fn run_blocking<T, F>(f: F) -> Result<T, SessionError>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, SessionError> + Send + 'static,
{
    if let Ok(handle) = tokio::runtime::Handle::try_current() {
        handle
            .spawn_blocking(f)
            .await
            .map_err(|_| SessionError::Unavailable)?
    } else {
        f()
    }
}

impl SessionJournal for SqliteSessionJournal {
    async fn claim(&self, owner: &Owner) -> Result<(), SessionError> {
        let inner = Arc::clone(&self.inner);
        let owner_cloned = owner.clone();
        let self_cloned = self.clone();
        run_blocking(move || {
            let lease = if inner.exclusive {
                inner.store.claim_exclusive(&owner_cloned)
            } else {
                inner.store.claim_takeover(&owner_cloned)
            }
            .map_err(map_persistence_error)?;
            self_cloned.store_lease(lease)
        })
        .await
    }

    async fn append(&self, owner: &Owner, record: JournalRecord) -> Result<(), SessionError> {
        let lease = self.lookup_lease(owner)?;
        let inner = Arc::clone(&self.inner);
        let self_cloned = self.clone();
        run_blocking(move || {
            let result = match record {
                JournalRecord::Intent(frame) => {
                    let scope = Owner::from(&frame.scope);
                    let intent = command_to_intent(&frame.command);
                    inner
                        .store
                        .commit_intent(&lease, &scope, &intent)
                        .map(|receipt| {
                            let _offset = receipt.offset();
                        })
                }
                JournalRecord::Event(frame) => {
                    let scope = Owner::from(&frame.scope);
                    let seq = DomainEventOrder(frame.sequence.0);
                    let event = event_to_db(&frame.event);
                    inner
                        .store
                        .append_event(&lease, &scope, seq, &event)
                        .map(|_offset| ())
                }
            };
            match result {
                Ok(()) => Ok(()),
                Err(PersistenceError::StaleGeneration) => {
                    self_cloned.evict_lease_if_matches(&lease)?;
                    Err(SessionError::Stale)
                }
                Err(err) => Err(map_persistence_error(err)),
            }
        })
        .await
    }

    async fn read(
        &self,
        conversation: &Conversation,
        after: JournalOffset,
        limit: u32,
    ) -> Result<Vec<JournalRecord>, SessionError> {
        let inner = Arc::clone(&self.inner);
        let conversation_cloned = conversation.clone();
        run_blocking(move || {
            let page = inner
                .store
                .read_page(&conversation_cloned, DbOffset(after.0), limit)
                .map_err(map_persistence_error)?;
            Ok(page
                .records
                .into_iter()
                .map(stored_to_journal_record)
                .collect())
        })
        .await
    }

    async fn release(&self, owner: &Owner) -> Result<(), SessionError> {
        let lease = self.lookup_lease(owner)?;
        let inner = Arc::clone(&self.inner);
        let self_cloned = self.clone();
        run_blocking(move || {
            let result = inner.store.release(lease.clone());
            match result {
                Ok(()) => self_cloned.evict_lease_if_matches(&lease),
                Err(PersistenceError::StaleGeneration) => {
                    self_cloned.evict_lease_if_matches(&lease)?;
                    Err(SessionError::Stale)
                }
                Err(err) => Err(map_persistence_error(err)),
            }
        })
        .await
    }

    async fn rotate_lease(&self, current: &Owner, next: &Owner) -> Result<(), SessionError> {
        let lease = self.lookup_lease(current)?;
        let next_cloned = next.clone();
        let inner = Arc::clone(&self.inner);
        let self_cloned = self.clone();
        run_blocking(
            move || match inner.store.rotate_lease(&lease, &next_cloned) {
                Ok(new_lease) => self_cloned.store_lease(new_lease),
                Err(PersistenceError::StaleGeneration) => {
                    self_cloned.evict_lease_if_matches(&lease)?;
                    Err(SessionError::Stale)
                }
                Err(err) => Err(map_persistence_error(err)),
            },
        )
        .await
    }
}

impl RecoverableJournal for SqliteSessionJournal {
    async fn claim_recovery(&self, owner: &Owner) -> Result<(), SessionError> {
        let inner = Arc::clone(&self.inner);
        let owner_cloned = owner.clone();
        let self_cloned = self.clone();
        run_blocking(move || {
            let lease = inner
                .store
                .claim_takeover(&owner_cloned)
                .map_err(map_persistence_error)?;
            self_cloned.store_lease(lease)
        })
        .await
    }
}

/// Reconstructs original submissions, drafts and non-actionable requests from journal records.
pub fn reconstruct_from_records(
    conversation: Conversation,
    records: &[JournalRecord],
) -> Result<ReconstructedConversation, SessionError> {
    let mut converted = Vec::with_capacity(records.len());
    for (idx, record) in records.iter().enumerate() {
        let offset = u64::try_from(idx)
            .ok()
            .and_then(|n| n.checked_add(1))
            .ok_or(SessionError::Invalid)?;
        converted.push(journal_record_to_stored(offset, record));
    }
    Ok(recover_records(conversation, &converted))
}

/// Pages through a [`SessionJournal`] using bounded reads and reconstructs conversation state.
pub async fn reconstruct_conversation<J: SessionJournal>(
    journal: &J,
    conversation: &Conversation,
    page_size: u32,
) -> Result<ReconstructedConversation, SessionError> {
    if page_size == 0 {
        return Err(SessionError::Invalid);
    }
    let mut cursor = JournalOffset(0);
    let mut records = Vec::new();
    loop {
        let page = journal.read(conversation, cursor, page_size).await?;
        if page.is_empty() {
            break;
        }
        let step = u64::try_from(page.len()).map_err(|_| SessionError::Invalid)?;
        cursor = JournalOffset(cursor.0.checked_add(step).ok_or(SessionError::Invalid)?);
        records.extend(page);
    }
    reconstruct_from_records(conversation.clone(), &records)
}
