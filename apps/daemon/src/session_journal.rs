//! Implement the storage bridge here. The persistence crate owns the durable format.
use machina_domain::session::{Conversation, SessionScope as Owner};
use machina_ipc_protocol::{CommandFrame, EventFrame, SessionError};

/// Preserve commands as well as events so an intent without acknowledgement
/// can be recovered as unconfirmed. Historical records confer no authority.
#[derive(Clone)]
pub enum JournalRecord {
    Intent(CommandFrame),
    Event(EventFrame),
}

/// Counts all records, including intents. This offset is independent of the
/// live event sequence used by the host channel.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct JournalOffset(pub u64);

pub trait SessionJournal: Send + Sync {
    fn claim(&self, owner: &Owner) -> impl Future<Output = Result<(), SessionError>> + Send;
    fn append(
        &self,
        owner: &Owner,
        record: JournalRecord,
    ) -> impl Future<Output = Result<(), SessionError>> + Send;
    fn read(
        &self,
        conversation: &Conversation,
        after: JournalOffset,
        limit: u32,
    ) -> impl Future<Output = Result<Vec<JournalRecord>, SessionError>> + Send;
    fn release(&self, owner: &Owner) -> impl Future<Output = Result<(), SessionError>> + Send;
    fn rotate_lease(
        &self,
        current: &Owner,
        next: &Owner,
    ) -> impl Future<Output = Result<(), SessionError>> + Send {
        async move {
            if current.conversation != next.conversation {
                return Err(SessionError::Stale);
            }
            if current.attempt == next.attempt {
                return Err(SessionError::Conflict);
            }
            self.release(current).await?;
            self.claim(next).await
        }
    }
}

/// Extension trait for journals that support explicit fencing takeover during recovery.
pub trait RecoverableJournal: SessionJournal {
    fn claim_recovery(
        &self,
        owner: &Owner,
    ) -> impl Future<Output = Result<(), SessionError>> + Send;
}

mod convert;
mod sqlite;

pub use sqlite::{
    ReconstructedConversation, SqliteSessionJournal, reconstruct_conversation,
    reconstruct_from_records,
};
