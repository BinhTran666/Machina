use crate::{AttachmentId, ModelId, ProtocolVersion, RequestId, ServerId, SessionScope, TurnRef};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum SendMode {
    Send,
    Queue,
    Steer,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum PermissionDecision {
    AllowOnce,
    Deny,
    Dismiss,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ModelSelection {
    pub model_id: ModelId,
    pub effort: Option<String>,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum SessionCommand {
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
        turn: TurnRef,
        mode: SendMode,
        text: String,
        attachments: Vec<AttachmentId>,
    },
    Stop {
        turn: TurnRef,
    },
    Permission {
        turn: TurnRef,
        request_id: RequestId,
        decision: PermissionDecision,
    },
    Input {
        turn: TurnRef,
        request_id: RequestId,
        answer: String,
    },
    SaveDraft {
        text: String,
    },
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CommandFrame {
    pub protocol_version: ProtocolVersion,
    pub scope: SessionScope,
    pub command: SessionCommand,
}
