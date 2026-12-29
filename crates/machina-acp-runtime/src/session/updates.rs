use super::Models;
use crate::{
    Failure,
    acp::{ClientMethod, ClientReply, ElicitationReply, PermissionOutcome},
};
use machina_domain::session::{RequestId, SessionScope, ToolCallId, Turn};
use serde::Deserialize;
use serde_json::Value;
use std::{collections::BTreeMap, path::PathBuf};

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum StopReason {
    EndTurn,
    MaxTokens,
    MaxTurnRequests,
    Refusal,
    Cancelled,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ToolStatus {
    Pending,
    InProgress,
    Completed,
    Failed,
}

pub struct Diff {
    pub path: PathBuf,
    pub before: Option<String>,
    pub after: String,
}

pub struct ToolItems {
    pub output: Vec<String>,
    pub diffs: Vec<Diff>,
}

/// A missing field on a tool patch leaves the previous field unchanged.
/// `content: None` preserves prior tool content; `Some` replaces it (empty clears it).
pub struct ToolUpdate {
    pub id: ToolCallId,
    pub title: Option<String>,
    pub status: Option<ToolStatus>,
    pub content: Option<ToolItems>,
}

pub struct Event {
    pub scope: SessionScope,
    pub turn: Turn,
    pub update: Update,
}

/// Conversation data is private. No Debug or automatic logging of content.
pub enum Update {
    Text(String),
    UserText(String),
    Tool(ToolUpdate),
    Plan(Vec<String>),
    Permission {
        request: Request,
        tool: ToolCallId,
        title: Option<String>,
        can_allow_once: bool,
    },
    Question {
        request: Request,
        message: String,
        choices: Vec<String>,
    },
    ModelsChanged,
    Completed(StopReason),
}

#[derive(Clone, PartialEq, Eq)]
pub struct Request {
    pub scope: SessionScope,
    pub turn: Turn,
    pub id: RequestId,
}

pub enum Answer<'a> {
    AllowOnce,
    Deny,
    Input(&'a str),
    Cancel,
}

enum Kind {
    Permission {
        allow: Option<String>,
        deny: Option<String>,
    },
    Question {
        key: String,
        choices: Vec<String>,
    },
}

pub(super) struct Pending {
    pub request: Request,
    pub(super) rpc: Value,
    kind: Kind,
}

fn text(value: &Value) -> Result<String, Failure> {
    value.as_str().map(str::to_owned).ok_or(Failure::Malformed)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PermissionParams {
    tool_call: PermissionTool,
    options: Vec<PermissionOption>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PermissionTool {
    tool_call_id: String,
    title: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum PermissionOptionKind {
    AllowOnce,
    RejectOnce,
    #[serde(other)]
    Other,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PermissionOption {
    option_id: String,
    kind: Option<PermissionOptionKind>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FormParams {
    message: String,
    requested_schema: FormSchema,
}

#[derive(Deserialize)]
struct FormSchema {
    #[serde(rename = "type")]
    kind: Option<String>,
    properties: serde_json::Map<String, Value>,
}

impl Pending {
    pub(super) fn parse(
        rpc: Value,
        method: ClientMethod,
        p: &Value,
        request: Request,
    ) -> Result<Option<(Self, Update)>, Failure> {
        const MODE: &str = "mode";
        let (kind, update) = match method {
            ClientMethod::Permission => {
                let params = PermissionParams::deserialize(p).map_err(|_| Failure::Malformed)?;
                let mut allow = None;
                let mut deny = None;
                let mut seen = std::collections::HashSet::new();
                for option in params.options {
                    let id = option.option_id;
                    if id.is_empty() || !seen.insert(id.clone()) {
                        return Err(Failure::Malformed);
                    }
                    match option.kind {
                        Some(PermissionOptionKind::AllowOnce) => allow = Some(id),
                        Some(PermissionOptionKind::RejectOnce) => deny = Some(id),
                        Some(PermissionOptionKind::Other) | None => {}
                    }
                }
                let call = params.tool_call;
                let update = Update::Permission {
                    request: request.clone(),
                    tool: ToolCallId::new(call.tool_call_id).map_err(|_| Failure::Malformed)?,
                    title: call.title,
                    can_allow_once: allow.is_some(),
                };
                (Kind::Permission { allow, deny }, update)
            }
            ClientMethod::Elicitation if p[MODE] == "form" => {
                // The provider chooses the property name and its JSON Schema.
                const TYPE: &str = "type";
                const FORMAT: &str = "format";
                const ENUM: &str = "enum";
                let form = FormParams::deserialize(p).map_err(|_| Failure::Malformed)?;
                let schema = form.requested_schema;
                let fields = schema.properties;
                let Some((key, field)) = fields.iter().next() else {
                    return Ok(None);
                };
                if schema.kind.as_deref() != Some("object")
                    || fields.len() != 1
                    || field[TYPE] != "string"
                    || !field[FORMAT].is_null()
                {
                    return Ok(None);
                }
                let choices = match field.get(ENUM) {
                    Some(items) => items
                        .as_array()
                        .ok_or(Failure::Malformed)?
                        .iter()
                        .map(text)
                        .collect::<Result<Vec<_>, _>>()?,
                    None => Vec::new(),
                };
                (
                    Kind::Question {
                        key: key.clone(),
                        choices: choices.clone(),
                    },
                    Update::Question {
                        request: request.clone(),
                        message: form.message,
                        choices,
                    },
                )
            }
            ClientMethod::Elicitation | ClientMethod::Unknown => return Ok(None),
        };
        Ok(Some((Self { request, rpc, kind }, update)))
    }

    pub(super) fn reply<'a>(&'a self, answer: Answer<'a>) -> Result<ClientReply<'a>, Failure> {
        let result = match (&self.kind, answer) {
            (
                Kind::Permission {
                    allow: Some(id), ..
                },
                Answer::AllowOnce,
            )
            | (Kind::Permission { deny: Some(id), .. }, Answer::Deny) => ClientReply::Permission {
                outcome: PermissionOutcome::Selected { option_id: id },
            },
            (Kind::Permission { .. }, Answer::Cancel | Answer::Deny) => ClientReply::Permission {
                outcome: PermissionOutcome::Cancelled,
            },
            (Kind::Question { key, choices }, Answer::Input(value))
                if choices.is_empty() || choices.iter().any(|c| c == value) =>
            {
                ClientReply::Elicitation(ElicitationReply::Accept {
                    content: BTreeMap::from([(key.as_str(), value)]),
                })
            }
            (Kind::Question { .. }, Answer::Deny) => {
                ClientReply::Elicitation(ElicitationReply::Decline)
            }
            (Kind::Question { .. }, Answer::Cancel) => {
                ClientReply::Elicitation(ElicitationReply::Cancel)
            }
            (Kind::Permission { .. }, Answer::AllowOnce | Answer::Input(_))
            | (Kind::Question { .. }, Answer::AllowOnce | Answer::Input(_)) => {
                return Err(Failure::Unsupported);
            }
        };
        Ok(result)
    }
}

#[derive(Deserialize)]
struct UpdateParams {
    update: WireUpdate,
}

// Known update shapes must decode completely. Providers can add new kinds
// without causing a turn to fail or being mistaken for a known update.
#[derive(Deserialize)]
#[serde(
    tag = "sessionUpdate",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
enum WireUpdate {
    AgentMessageChunk {
        content: Content,
    },
    UserMessageChunk {
        content: Content,
    },
    Plan {
        entries: Vec<PlanEntry>,
    },
    ToolCall(ToolFields),
    ToolCallUpdate(ToolFields),
    ConfigOptionUpdate {
        config_options: Vec<Value>,
    },
    #[serde(other)]
    Other,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum Content {
    Text {
        text: String,
    },
    #[serde(other)]
    Other,
}

#[derive(Deserialize)]
struct PlanEntry {
    content: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ToolFields {
    tool_call_id: String,
    title: Option<String>,
    status: Option<ToolStatus>,
    content: Option<Vec<ToolContent>>,
}

#[derive(Deserialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
enum ToolContent {
    Diff {
        path: PathBuf,
        old_text: Option<String>,
        new_text: String,
    },
    Content {
        content: Content,
    },
    #[serde(other)]
    Other,
}

impl ToolFields {
    fn into_update(self) -> Result<Update, Failure> {
        let content = match self.content {
            None => None,
            Some(blocks) => {
                let mut items = ToolItems {
                    output: Vec::new(),
                    diffs: Vec::new(),
                };
                for block in blocks {
                    match block {
                        ToolContent::Diff {
                            path,
                            old_text,
                            new_text,
                        } => {
                            if !path.is_absolute() {
                                return Err(Failure::Malformed);
                            }
                            items.diffs.push(Diff {
                                path,
                                before: old_text,
                                after: new_text,
                            });
                        }
                        ToolContent::Content {
                            content: Content::Text { text },
                        } => items.output.push(text),
                        ToolContent::Content {
                            content: Content::Other,
                        }
                        | ToolContent::Other => {}
                    }
                }
                Some(items)
            }
        };
        Ok(Update::Tool(ToolUpdate {
            id: ToolCallId::new(self.tool_call_id).map_err(|_| Failure::Malformed)?,
            title: self.title,
            status: self.status,
            content,
        }))
    }
}

pub(super) fn decode(params: &Value, models: &mut Models) -> Result<Option<Update>, Failure> {
    let params = UpdateParams::deserialize(params).map_err(|_| Failure::Malformed)?;
    let update = match params.update {
        WireUpdate::AgentMessageChunk {
            content: Content::Text { text },
        } => Update::Text(text),
        WireUpdate::UserMessageChunk {
            content: Content::Text { text },
        } => Update::UserText(text),
        WireUpdate::Plan { entries } => {
            Update::Plan(entries.into_iter().map(|e| e.content).collect())
        }
        WireUpdate::ToolCall(fields) if fields.title.is_none() => return Err(Failure::Malformed),
        WireUpdate::ToolCall(fields) | WireUpdate::ToolCallUpdate(fields) => {
            fields.into_update()?
        }
        WireUpdate::ConfigOptionUpdate { config_options } => {
            *models = Models::parse(&config_options)?;
            Update::ModelsChanged
        }
        WireUpdate::AgentMessageChunk {
            content: Content::Other,
        }
        | WireUpdate::UserMessageChunk {
            content: Content::Other,
        }
        | WireUpdate::Other => return Ok(None),
    };
    Ok(Some(update))
}
