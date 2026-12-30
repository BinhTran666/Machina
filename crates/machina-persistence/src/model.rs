//! Domain-native journal records, leases, receipts and configuration types.
//! Debug formatting redacts private conversation content, aliases and bindings.

use machina_domain::session::{
    AttachmentId, AttemptId, Conversation, EventOrder, ExecutionHost, InvalidId, ModelId,
    ProfileId, ProviderId, RequestId, ServerId, SessionScope, ToolCallId, Turn,
};
use std::fmt;

/// Monotonic record position within one conversation, counting both intents and events.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct JournalOffset(pub u64);

/// Monotonic writer fencing token incremented on every claim for a conversation.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct WriterGeneration(pub u64);

/// Opaque host-local account binding key. Never printed in diagnostics.
#[derive(Clone, PartialEq, Eq, Hash)]
pub struct BindingKey(String);

impl BindingKey {
    pub fn new(value: impl Into<String>) -> Result<Self, InvalidId> {
        let value = value.into();
        if value.is_empty()
            || value.len() > 256
            || value.trim() != value
            || value.chars().any(char::is_control)
        {
            return Err(InvalidId);
        }
        Ok(Self(value))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Debug for BindingKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("BindingKey(<redacted>)")
    }
}

/// Host- and provider-scoped mapping between a numeric profile handle and an opaque binding key.
#[derive(Clone, PartialEq, Eq)]
pub struct ProfileBinding {
    pub host: ExecutionHost,
    pub provider: ProviderId,
    pub profile: ProfileId,
    pub binding_key: BindingKey,
    pub display_alias: String,
}

impl fmt::Debug for ProfileBinding {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ProfileBinding")
            .field("host", &self.host)
            .field("provider", &self.provider)
            .field("profile", &self.profile)
            .field("binding_key", &"<redacted>")
            .field("display_alias", &"<redacted>")
            .finish()
    }
}

/// Proof of exclusive writer ownership returned only by a committed claim.
#[must_use]
#[derive(Clone, PartialEq, Eq)]
pub struct WriterLease {
    owner: SessionScope,
    generation: WriterGeneration,
}

impl WriterLease {
    pub(crate) fn new(owner: SessionScope, generation: WriterGeneration) -> Self {
        Self { owner, generation }
    }

    pub fn owner(&self) -> &SessionScope {
        &self.owner
    }

    pub fn conversation(&self) -> &Conversation {
        &self.owner.conversation
    }

    pub fn attempt(&self) -> &AttemptId {
        &self.owner.attempt
    }

    pub fn generation(&self) -> WriterGeneration {
        self.generation
    }
}

impl fmt::Debug for WriterLease {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("WriterLease")
            .field("owner", &self.owner)
            .field("generation", &self.generation)
            .finish()
    }
}

/// Durable receipt constructed exclusively after an intent transaction commits.
#[must_use]
#[derive(Clone, PartialEq, Eq)]
pub struct IntentReceipt {
    owner: SessionScope,
    generation: WriterGeneration,
    offset: JournalOffset,
    submission: Option<Turn>,
}

impl IntentReceipt {
    pub(crate) fn new(
        owner: SessionScope,
        generation: WriterGeneration,
        offset: JournalOffset,
        submission: Option<Turn>,
    ) -> Self {
        Self {
            owner,
            generation,
            offset,
            submission,
        }
    }

    pub fn owner(&self) -> &SessionScope {
        &self.owner
    }

    pub fn generation(&self) -> WriterGeneration {
        self.generation
    }

    pub fn offset(&self) -> JournalOffset {
        self.offset
    }

    pub fn submission(&self) -> Option<&Turn> {
        self.submission.as_ref()
    }
}

impl fmt::Debug for IntentReceipt {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("IntentReceipt")
            .field("owner", &self.owner)
            .field("generation", &self.generation)
            .field("offset", &self.offset)
            .field("submission", &self.submission)
            .finish()
    }
}

#[derive(Clone, Copy, Default, Debug, PartialEq, Eq)]
pub struct Capabilities {
    pub resume: bool,
    pub queue: bool,
    pub steer: bool,
    pub permissions: bool,
    pub input: bool,
    pub attachments: bool,
    pub mcp: bool,
    pub model_selection: bool,
    pub effort: bool,
    pub plans: bool,
    pub context: bool,
    pub child_work: bool,
}

#[derive(Clone, PartialEq, Eq)]
pub struct ModelSelection {
    pub model_id: ModelId,
    pub effort: Option<String>,
}

impl fmt::Debug for ModelSelection {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ModelSelection")
            .field("model_id", &self.model_id)
            .field("has_effort", &self.effort.is_some())
            .finish()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SendMode {
    Send,
    Queue,
    Steer,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PermissionDecision {
    AllowOnce,
    Deny,
    Dismiss,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DeliveryState {
    Queued,
    Acknowledged,
    NotSent,
    Unconfirmed,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ToolStatus {
    Pending,
    Running,
    Completed,
    Denied,
    Failed,
    Cancelled,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StopReason {
    EndTurn,
    Cancelled,
    MaxTokens,
    MaxTurnRequests,
    Refusal,
    Error,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FailureCode {
    Invalid,
    Stale,
    Unsupported,
    Unavailable,
    AuthenticationRequired,
    Interrupted,
    Conflict,
    Timeout,
}

#[derive(Clone, PartialEq, Eq)]
pub enum JournalIntent {
    Start {
        model: Option<ModelSelection>,
        mcp_servers: Vec<ServerId>,
    },
    Resume {
        after: u32,
    },
    SelectModel {
        model: ModelSelection,
    },
    Submit {
        turn: Turn,
        mode: SendMode,
        text: String,
        attachments: Vec<AttachmentId>,
    },
    Stop {
        turn: Turn,
    },
    Permission {
        turn: Turn,
        request_id: RequestId,
        decision: PermissionDecision,
    },
    Input {
        turn: Turn,
        request_id: RequestId,
        answer: String,
    },
    SaveDraft {
        text: String,
    },
}

impl fmt::Debug for JournalIntent {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Start { model, mcp_servers } => f
                .debug_struct("Start")
                .field("has_model", &model.is_some())
                .field("mcp_server_count", &mcp_servers.len())
                .finish(),
            Self::Resume { after } => f.debug_struct("Resume").field("after", after).finish(),
            Self::SelectModel { model } => f
                .debug_struct("SelectModel")
                .field("model_id", &model.model_id)
                .finish(),
            Self::Submit {
                turn,
                mode,
                text,
                attachments,
            } => f
                .debug_struct("Submit")
                .field("turn", turn)
                .field("mode", mode)
                .field("text_bytes", &text.len())
                .field("attachment_count", &attachments.len())
                .finish(),
            Self::Stop { turn } => f.debug_struct("Stop").field("turn", turn).finish(),
            Self::Permission {
                turn,
                request_id,
                decision,
            } => f
                .debug_struct("Permission")
                .field("turn", turn)
                .field("request_id", request_id)
                .field("decision", decision)
                .finish(),
            Self::Input {
                turn,
                request_id,
                answer,
            } => f
                .debug_struct("Input")
                .field("turn", turn)
                .field("request_id", request_id)
                .field("answer_bytes", &answer.len())
                .finish(),
            Self::SaveDraft { text } => f
                .debug_struct("SaveDraft")
                .field("text_bytes", &text.len())
                .finish(),
        }
    }
}

#[derive(Clone, PartialEq, Eq)]
pub enum TurnUpdate {
    Delivery {
        state: DeliveryState,
    },
    Text {
        delta: String,
    },
    Tool {
        tool_call_id: ToolCallId,
        title: String,
        status: ToolStatus,
        output: String,
    },
    Diff {
        tool_call_id: ToolCallId,
        path: String,
        patch: String,
    },
    Plan {
        steps: Vec<String>,
    },
    Context {
        used: u32,
        limit: u32,
    },
    ChildWork {
        task_id: ToolCallId,
        title: String,
        status: ToolStatus,
    },
    PermissionRequested {
        request_id: RequestId,
        tool_call_id: ToolCallId,
        action: String,
        target: String,
    },
    PermissionResolved {
        request_id: RequestId,
        decision: PermissionDecision,
    },
    InputRequested {
        request_id: RequestId,
        prompt: String,
        choices: Vec<String>,
    },
    InputResolved {
        request_id: RequestId,
    },
    Completed {
        reason: StopReason,
    },
    Failed {
        error: FailureCode,
    },
}

impl fmt::Debug for TurnUpdate {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Delivery { state } => f.debug_struct("Delivery").field("state", state).finish(),
            Self::Text { delta } => f
                .debug_struct("Text")
                .field("delta_bytes", &delta.len())
                .finish(),
            Self::Tool {
                tool_call_id,
                title: _,
                status,
                output,
            } => f
                .debug_struct("Tool")
                .field("tool_call_id", tool_call_id)
                .field("status", status)
                .field("output_bytes", &output.len())
                .finish(),
            Self::Diff {
                tool_call_id,
                path: _,
                patch,
            } => f
                .debug_struct("Diff")
                .field("tool_call_id", tool_call_id)
                .field("patch_bytes", &patch.len())
                .finish(),
            Self::Plan { steps } => f
                .debug_struct("Plan")
                .field("step_count", &steps.len())
                .finish(),
            Self::Context { used, limit } => f
                .debug_struct("Context")
                .field("used", used)
                .field("limit", limit)
                .finish(),
            Self::ChildWork {
                task_id,
                title: _,
                status,
            } => f
                .debug_struct("ChildWork")
                .field("task_id", task_id)
                .field("status", status)
                .finish(),
            Self::PermissionRequested {
                request_id,
                tool_call_id,
                action: _,
                target: _,
            } => f
                .debug_struct("PermissionRequested")
                .field("request_id", request_id)
                .field("tool_call_id", tool_call_id)
                .finish(),
            Self::PermissionResolved {
                request_id,
                decision,
            } => f
                .debug_struct("PermissionResolved")
                .field("request_id", request_id)
                .field("decision", decision)
                .finish(),
            Self::InputRequested {
                request_id,
                prompt: _,
                choices,
            } => f
                .debug_struct("InputRequested")
                .field("request_id", request_id)
                .field("choice_count", &choices.len())
                .finish(),
            Self::InputResolved { request_id } => f
                .debug_struct("InputResolved")
                .field("request_id", request_id)
                .finish(),
            Self::Completed { reason } => {
                f.debug_struct("Completed").field("reason", reason).finish()
            }
            Self::Failed { error } => f.debug_struct("Failed").field("error", error).finish(),
        }
    }
}

#[derive(Clone, PartialEq, Eq)]
pub enum JournalEvent {
    Ready {
        capabilities: Capabilities,
        model: Option<ModelSelection>,
    },
    Turn {
        turn: Turn,
        update: TurnUpdate,
    },
    Error {
        error: FailureCode,
    },
}

impl fmt::Debug for JournalEvent {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Ready {
                capabilities,
                model,
            } => f
                .debug_struct("Ready")
                .field("capabilities", capabilities)
                .field("has_model", &model.is_some())
                .finish(),
            Self::Turn { turn, update } => f
                .debug_struct("Turn")
                .field("turn", turn)
                .field("update", update)
                .finish(),
            Self::Error { error } => f.debug_struct("Error").field("error", error).finish(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RecordPayload {
    Intent(JournalIntent),
    Event {
        sequence: EventOrder,
        event: JournalEvent,
    },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StoredRecord {
    pub offset: JournalOffset,
    pub scope: SessionScope,
    pub payload: RecordPayload,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct JournalPage {
    pub records: Vec<StoredRecord>,
    pub next_offset: JournalOffset,
    pub has_more: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StoreConfig {
    pub bound_host: Option<ExecutionHost>,
    pub busy_timeout_ms: u32,
    pub max_page_size: u32,
    pub max_database_bytes: Option<u64>,
    pub read_only: bool,
}

impl Default for StoreConfig {
    fn default() -> Self {
        Self {
            bound_host: None,
            busy_timeout_ms: 5_000,
            max_page_size: 256,
            max_database_bytes: None,
            read_only: false,
        }
    }
}

impl StoreConfig {
    pub fn for_host(host: ExecutionHost) -> Self {
        Self {
            bound_host: Some(host),
            ..Self::default()
        }
    }

    pub fn read_only() -> Self {
        Self {
            read_only: true,
            ..Self::default()
        }
    }

    pub(crate) fn effective_max_page_size(&self) -> u32 {
        self.max_page_size.clamp(1, 1_000)
    }
}

/// Strictly aggregate diagnostics containing zero message bodies or account identifiers.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct StoreDiagnostic {
    pub schema_version: u32,
    pub bound_host_kind: Option<&'static str>,
    pub conversation_count: u64,
    pub total_record_count: u64,
    pub unconfirmed_submission_count: u64,
    pub queued_submission_count: u64,
    pub expired_approval_count: u64,
}

impl fmt::Display for StoreDiagnostic {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "schema={} host={} conversations={} records={} unconfirmed={} queued={} expired_approvals={}",
            self.schema_version,
            self.bound_host_kind.unwrap_or("unbound"),
            self.conversation_count,
            self.total_record_count,
            self.unconfirmed_submission_count,
            self.queued_submission_count,
            self.expired_approval_count
        )
    }
}
