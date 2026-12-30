//! Daemon-owned SQLite storage, migrations and crash-safe session recovery.

mod codec;
mod error;
mod model;
mod recovery;
mod schema;
mod store;

pub use error::{InitFailureReason, PersistenceError};
pub use model::{
    BindingKey, Capabilities, DeliveryState, FailureCode, IntentReceipt, JournalEvent,
    JournalIntent, JournalOffset, JournalPage, ModelSelection, PermissionDecision, ProfileBinding,
    RecordPayload, SendMode, StopReason, StoreConfig, StoreDiagnostic, StoredRecord, ToolStatus,
    TurnUpdate, WriterGeneration, WriterLease,
};
pub use recovery::{
    ContextUsage, RecoveredChildWork, RecoveredConversation, RecoveredDiff, RecoveredRequest,
    RecoveredSubmission, RecoveredTool, RequestKind, RequestResolution, TurnOutcome,
    recover_records,
};
pub use schema::CURRENT_SCHEMA_VERSION;
pub use store::SessionJournalStore;
