use crate::{Failure, process::Program};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{collections::BTreeMap, path::Path, process::Stdio};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdin, ChildStdout},
};

pub(crate) const MAX_FRAME: usize = 256 * 1024;
pub(crate) const SESSION_ID: &str = "sessionId";
const JSON_RPC: &str = "2.0";
const METHOD_NOT_FOUND: i64 = -32601;

#[derive(Serialize)]
pub(crate) struct EmptyObject {}

#[derive(Serialize)]
pub(crate) struct ElicitationCapabilities {
    pub(crate) form: EmptyObject,
}

#[derive(Serialize)]
pub(crate) struct ClientCapabilities {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) elicitation: Option<ElicitationCapabilities>,
}

#[derive(Serialize)]
pub(crate) struct ClientInfo {
    pub(crate) name: &'static str,
    pub(crate) version: &'static str,
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub(crate) enum McpServer<'a> {
    Http {
        name: &'a str,
        url: &'a str,
        headers: [&'static str; 0],
    },
}

#[derive(Serialize)]
pub(crate) struct EmbeddedResource<'a> {
    pub(crate) uri: &'a str,
    pub(crate) text: &'a str,
}

#[derive(Serialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub(crate) enum PromptBlock<'a> {
    Text { text: &'a str },
    Image { mime_type: &'a str, data: &'a str },
    Resource { resource: EmbeddedResource<'a> },
}

// Couple the method to its parameters so callers cannot send a prompt
// with a load payload or forget the session ID when resuming.
#[derive(Serialize)]
#[serde(tag = "method", content = "params", rename_all_fields = "camelCase")]
pub(crate) enum AgentRequest<'a> {
    #[serde(rename = "initialize")]
    Initialize {
        protocol_version: u64,
        client_capabilities: ClientCapabilities,
        client_info: ClientInfo,
    },
    #[serde(rename = "authenticate")]
    Authenticate { method_id: &'a str },
    #[serde(rename = "session/new")]
    New {
        cwd: &'a str,
        mcp_servers: Vec<McpServer<'a>>,
    },
    #[serde(rename = "session/load")]
    Load {
        session_id: &'a str,
        cwd: &'a str,
        mcp_servers: Vec<McpServer<'a>>,
    },
    #[serde(rename = "session/resume")]
    Resume {
        session_id: &'a str,
        cwd: &'a str,
        mcp_servers: Vec<McpServer<'a>>,
    },
    #[serde(rename = "session/set_config_option")]
    SetConfigOption {
        session_id: &'a str,
        config_id: &'a str,
        value: &'a str,
    },
    #[serde(rename = "session/prompt")]
    Prompt {
        session_id: &'a str,
        prompt: Vec<PromptBlock<'a>>,
    },
}

#[derive(Serialize)]
#[serde(tag = "method", content = "params", rename_all_fields = "camelCase")]
enum AgentNotification<'a> {
    #[serde(rename = "session/cancel")]
    Cancel { session_id: &'a str },
}

#[derive(Serialize)]
struct RequestFrame<'a> {
    jsonrpc: &'static str,
    id: u64,
    #[serde(flatten)]
    request: AgentRequest<'a>,
}

#[derive(Serialize)]
struct NotificationFrame<'a> {
    jsonrpc: &'static str,
    #[serde(flatten)]
    notification: AgentNotification<'a>,
}

#[derive(Serialize)]
#[serde(untagged)]
pub(crate) enum ClientReply<'a> {
    Permission { outcome: PermissionOutcome<'a> },
    Elicitation(ElicitationReply<'a>),
}

#[derive(Serialize)]
#[serde(
    tag = "outcome",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub(crate) enum PermissionOutcome<'a> {
    Selected { option_id: &'a str },
    Cancelled,
}

#[derive(Serialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub(crate) enum ElicitationReply<'a> {
    Accept { content: BTreeMap<&'a str, &'a str> },
    Decline,
    Cancel,
}

#[derive(Serialize)]
struct ResponseFrame<'a> {
    jsonrpc: &'static str,
    id: &'a Value,
    result: ClientReply<'a>,
}

#[derive(Serialize)]
struct ErrorResponseFrame<'a> {
    jsonrpc: &'static str,
    id: &'a Value,
    error: RpcErrorResponse,
}

#[derive(Serialize)]
struct RpcErrorResponse {
    code: i64,
    message: &'static str,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum ClientMethod {
    Permission,
    Elicitation,
    Unknown,
}

// Reject ambiguous envelopes before interpreting a provider payload.
#[derive(Deserialize)]
#[serde(untagged, deny_unknown_fields)]
enum Frame {
    Response {
        jsonrpc: String,
        id: u64,
        result: Value,
    },
    Error {
        jsonrpc: String,
        id: u64,
        error: RpcError,
    },
    Call {
        jsonrpc: String,
        id: Value,
        method: String,
        #[serde(default)]
        params: Value,
    },
    Notification {
        jsonrpc: String,
        method: String,
        #[serde(default)]
        params: Value,
    },
}

#[derive(Deserialize)]
struct RpcError {
    code: i64,
    #[serde(rename = "message")]
    _message: String,
}

pub(crate) enum Incoming {
    Response(Value),
    Call {
        id: Value,
        method: ClientMethod,
        params: Value,
    },
    SessionUpdate(Value),
    Extension,
}

/// Exactly one client request outstanding. Agent requests use their own ID space.
pub(crate) struct Peer {
    child: Option<Child>,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
    partial: Vec<u8>,
    last_id: u64,
}

pub(crate) struct PreparedRequest {
    id: u64,
    bytes: Vec<u8>,
}

impl Peer {
    pub(crate) fn spawn(program: &Program, dir: &Path, args: &[&str]) -> Result<Self, Failure> {
        let mut child = program.command(dir, args).stdin(Stdio::piped()).spawn()?;
        let input = child.stdin.take().ok_or(Failure::Unavailable)?;
        let output = BufReader::new(child.stdout.take().ok_or(Failure::Unavailable)?);
        Ok(Self {
            child: Some(child),
            input,
            output,
            partial: Vec::new(),
            last_id: 0,
        })
    }

    pub(crate) fn retire(&mut self) {
        // kill_on_drop also handles abandoned operations and timed-out writes.
        drop(self.child.take());
    }

    pub(crate) fn prepare_request(
        &self,
        request: AgentRequest<'_>,
    ) -> Result<PreparedRequest, Failure> {
        let id = self.last_id.checked_add(1).ok_or(Failure::Oversized)?;
        let bytes = self.encode(RequestFrame {
            jsonrpc: JSON_RPC,
            id,
            request,
        })?;
        Ok(PreparedRequest { id, bytes })
    }

    pub(crate) async fn write_prepared(
        &mut self,
        prepared: PreparedRequest,
    ) -> Result<(), Failure> {
        self.last_id = prepared.id;
        self.write_encoded(&prepared.bytes).await
    }

    pub(crate) async fn request(&mut self, request: AgentRequest<'_>) -> Result<(), Failure> {
        let prepared = self.prepare_request(request)?;
        self.write_prepared(prepared).await
    }

    pub(crate) async fn cancel(&mut self, session_id: &str) -> Result<(), Failure> {
        self.send(NotificationFrame {
            jsonrpc: JSON_RPC,
            notification: AgentNotification::Cancel { session_id },
        })
        .await
    }

    pub(crate) async fn reply(
        &mut self,
        id: &Value,
        result: ClientReply<'_>,
    ) -> Result<(), Failure> {
        self.send(ResponseFrame {
            jsonrpc: JSON_RPC,
            id,
            result,
        })
        .await
    }

    fn encode(&self, frame: impl Serialize) -> Result<Vec<u8>, Failure> {
        if self.child.is_none() {
            return Err(Failure::Exited);
        }
        let mut bytes = serde_json::to_vec(&frame).map_err(|_| Failure::Malformed)?;
        bytes.push(b'\n');
        if bytes.len() > MAX_FRAME {
            return Err(Failure::Oversized);
        }
        Ok(bytes)
    }

    async fn write_encoded(&mut self, bytes: &[u8]) -> Result<(), Failure> {
        // A cancelled write might already have reached the agent. Never reuse this pipe.
        let child = self.child.take().ok_or(Failure::Exited)?;
        self.input.write_all(bytes).await?;
        self.child = Some(child);
        Ok(())
    }

    async fn send(&mut self, frame: impl Serialize) -> Result<(), Failure> {
        let bytes = self.encode(frame)?;
        self.write_encoded(&bytes).await
    }

    pub(crate) async fn receive(&mut self) -> Result<Incoming, Failure> {
        if self.child.is_none() {
            return Err(Failure::Exited);
        }
        // Keep partial bytes across a select! interrupted by a user decision.
        let remaining = MAX_FRAME + 1 - self.partial.len();
        let len = (&mut self.output)
            .take(remaining as u64)
            .read_until(b'\n', &mut self.partial)
            .await?;
        if self.partial.len() > MAX_FRAME {
            return Err(Failure::Oversized);
        }
        if len == 0 && self.partial.is_empty() {
            return Err(Failure::Exited);
        }
        if self.partial.last() != Some(&b'\n') {
            return Err(Failure::Malformed);
        }
        let frame = serde_json::from_slice(&self.partial).map_err(|_| Failure::Malformed)?;
        self.partial.clear();
        match frame {
            Frame::Response {
                jsonrpc,
                id,
                result,
            } => {
                self.correlate(&jsonrpc, id)?;
                if !result.is_object() {
                    return Err(Failure::Malformed);
                }
                Ok(Incoming::Response(result))
            }
            Frame::Error { jsonrpc, id, error } => {
                self.correlate(&jsonrpc, id)?;
                Err(match error.code {
                    -32000 => Failure::AuthenticationRequired,
                    METHOD_NOT_FOUND => Failure::Unsupported,
                    _ => Failure::Rejected,
                })
            }
            Frame::Call {
                jsonrpc,
                id,
                method,
                params,
            } if jsonrpc == JSON_RPC && (id.is_string() || id.is_i64()) => {
                let method = match method.as_str() {
                    "session/request_permission" => ClientMethod::Permission,
                    "elicitation/create" => ClientMethod::Elicitation,
                    _ => ClientMethod::Unknown,
                };
                Ok(Incoming::Call { id, method, params })
            }
            Frame::Notification {
                jsonrpc,
                method,
                params,
            } if jsonrpc == JSON_RPC => match method.as_str() {
                "session/update" => Ok(Incoming::SessionUpdate(params)),
                name if name.starts_with('_') => Ok(Incoming::Extension),
                _ => Err(Failure::Malformed),
            },
            Frame::Call { .. } | Frame::Notification { .. } => Err(Failure::Malformed),
        }
    }

    fn correlate(&self, version: &str, id: u64) -> Result<(), Failure> {
        if version != JSON_RPC {
            return Err(Failure::Malformed);
        }
        if id != self.last_id {
            return Err(Failure::UnmatchedResponse);
        }
        Ok(())
    }

    pub(crate) async fn decline(&mut self, id: Value, method: ClientMethod) -> Result<(), Failure> {
        match method {
            ClientMethod::Permission => {
                self.reply(
                    &id,
                    ClientReply::Permission {
                        outcome: PermissionOutcome::Cancelled,
                    },
                )
                .await
            }
            ClientMethod::Elicitation => {
                self.reply(&id, ClientReply::Elicitation(ElicitationReply::Cancel))
                    .await
            }
            ClientMethod::Unknown => {
                self.send(ErrorResponseFrame {
                    jsonrpc: JSON_RPC,
                    id: &id,
                    error: RpcErrorResponse {
                        code: METHOD_NOT_FOUND,
                        message: "Method not found",
                    },
                })
                .await
            }
        }
    }
}
