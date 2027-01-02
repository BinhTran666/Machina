use crate::{
    Capabilities, EventOrder, ModelId, ModelSelection, PermissionDecision, ProtocolVersion,
    RequestId, SessionScope, ToolCallId, TurnRef,
};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum Delivery {
    Queued,
    Acknowledged,
    NotSent,
    Unconfirmed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum ToolStatus {
    Pending,
    Running,
    Completed,
    Denied,
    Failed,
    Cancelled,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum StopReason {
    EndTurn,
    Cancelled,
    MaxTokens,
    MaxTurnRequests,
    Refusal,
    Error,
}

/// Closed error codes avoid forwarding arbitrary provider or transport diagnostics.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum SessionError {
    Invalid,
    Stale,
    Unsupported,
    Unavailable,
    AuthenticationRequired,
    Interrupted,
    Conflict,
    Timeout,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum TurnUpdate {
    Delivery {
        state: Delivery,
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
        error: SessionError,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReadyModelSelection {
    model_id: ModelId,
    effort: Option<String>,
}

fn deserialize_ready_model<'de, D>(deserializer: D) -> Result<Option<ModelSelection>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Option::<ReadyModelSelection>::deserialize(deserializer).map(|opt| {
        opt.map(|m| ModelSelection {
            model_id: m.model_id,
            effort: m.effort,
        })
    })
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum SessionEvent {
    Ready {
        capabilities: Capabilities,
        #[serde(default, deserialize_with = "deserialize_ready_model")]
        model: Option<ModelSelection>,
    },
    Turn {
        turn: TurnRef,
        update: TurnUpdate,
    },
    Error {
        error: SessionError,
    },
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct EventFrame {
    pub protocol_version: ProtocolVersion,
    pub scope: SessionScope,
    pub sequence: EventOrder,
    pub event: SessionEvent,
}

impl EventFrame {
    /// Live delivery only. Historical replay may contain earlier attempts.
    pub fn is_next(&self, current: &SessionScope, after: u32) -> bool {
        self.scope == *current && after.checked_add(1) == Some(self.sequence.0.get())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum ActiveTurnState {
    AwaitingAck,
    Running,
    Cancelling,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ActiveTurnSnapshot {
    pub turn: TurnRef,
    pub state: ActiveTurnState,
}

/// Read-only point-in-time host session state for quiet live reattachment.
/// Never carries pending approvals, history, or replay payloads.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct HostSessionSnapshot {
    pub protocol_version: ProtocolVersion,
    pub scope: SessionScope,
    pub sequence: u32,
    pub capabilities: Capabilities,
    #[serde(default, deserialize_with = "deserialize_ready_model")]
    pub model: Option<ModelSelection>,
    pub active_turn: Option<ActiveTurnSnapshot>,
}
