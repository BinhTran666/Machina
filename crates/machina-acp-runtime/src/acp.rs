mod wire;
use crate::{Agent, Failure, Handshake, Version, process::Program};
use serde::Deserialize;
use serde_json::Value;
use std::path::Path;
pub(crate) use wire::{
    AgentRequest, ClientMethod, ClientReply, ElicitationReply, EmbeddedResource, Incoming,
    MAX_FRAME, McpServer, Peer, PermissionOutcome, PromptBlock, SESSION_ID,
};
use wire::{ClientCapabilities, ClientInfo, ElicitationCapabilities, EmptyObject};

const PROTOCOL_VERSION: u64 = 1;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Initialize {
    protocol_version: u64,
    #[serde(default)]
    agent_capabilities: Capabilities,
    agent_info: Option<Info>,
    #[serde(default)]
    auth_methods: Vec<AuthMethod>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct Capabilities {
    pub(crate) load_session: bool,
    pub(crate) session_capabilities: Sessions,
    pub(crate) prompt_capabilities: Prompts,
    pub(crate) mcp_capabilities: Mcp,
}

#[derive(Default, Deserialize)]
pub(crate) struct Sessions {
    pub(crate) resume: Option<serde_json::Map<String, Value>>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct Prompts {
    pub(crate) image: bool,
    pub(crate) embedded_context: bool,
}

#[derive(Default, Deserialize)]
#[serde(default)]
pub(crate) struct Mcp {
    pub(crate) http: bool,
}

#[derive(Deserialize)]
struct Info {
    name: String,
    version: String,
}

#[derive(Deserialize)]
struct AuthMethod {
    id: String,
    #[serde(rename = "name")]
    _name: String,
    #[serde(rename = "type")]
    kind: Option<String>,
}

pub(crate) struct Negotiated {
    pub(crate) handshake: Handshake,
    pub(crate) capabilities: Capabilities,
    pub(crate) methods: Vec<String>,
}

impl Initialize {
    fn verify(self, agent: &Agent, denied: usize) -> Result<Negotiated, Failure> {
        if self.protocol_version != PROTOCOL_VERSION {
            return Err(Failure::IncompatibleProtocol);
        }
        let reported_name = self.agent_info.as_ref().and_then(|info| {
            agent
                .peer_names
                .iter()
                .copied()
                .find(|name| info.name.eq_ignore_ascii_case(name))
        });
        if reported_name.is_none()
            && self.agent_info.as_ref().is_some_and(|info| {
                crate::AGENTS
                    .iter()
                    .flat_map(|a| a.peer_names)
                    .any(|name| info.name.eq_ignore_ascii_case(name))
            })
        {
            return Err(Failure::UnexpectedAdapter);
        }
        let handshake = Handshake {
            load_session: self.agent_capabilities.load_session,
            auth_methods: self.auth_methods.len(),
            denied_permissions: denied,
            reported_name,
            version: self
                .agent_info
                .and_then(|info| Version::parse(&info.version)),
        };
        let mut ids = std::collections::HashSet::new();
        if self
            .auth_methods
            .iter()
            .any(|m| m.id.is_empty() || !ids.insert(&m.id))
        {
            return Err(Failure::Malformed);
        }
        let methods = self
            .auth_methods
            .into_iter()
            .filter(|m| matches!(m.kind.as_deref(), None | Some("agent")))
            .map(|m| m.id)
            .collect();
        Ok(Negotiated {
            handshake,
            capabilities: self.agent_capabilities,
            methods,
        })
    }
}

pub(crate) async fn negotiate(
    agent: &Agent,
    peer: &mut Peer,
    forms: bool,
) -> Result<Negotiated, Failure> {
    let client_capabilities = ClientCapabilities {
        elicitation: forms.then_some(ElicitationCapabilities {
            form: EmptyObject {},
        }),
    };
    peer.request(AgentRequest::Initialize {
        protocol_version: PROTOCOL_VERSION,
        client_capabilities,
        client_info: ClientInfo {
            name: "machina",
            version: env!("CARGO_PKG_VERSION"),
        },
    })
    .await?;
    let mut denied = 0;
    for _ in 0..64 {
        match peer.receive().await? {
            Incoming::Response(value) => {
                let init: Initialize =
                    serde_json::from_value(value).map_err(|_| Failure::Malformed)?;
                return init.verify(agent, denied);
            }
            Incoming::Extension => continue,
            Incoming::Call { id, method, .. } => {
                if method == ClientMethod::Permission {
                    denied += 1;
                }
                peer.decline(id, method).await?;
            }
            Incoming::SessionUpdate(_) => return Err(Failure::Malformed),
        }
    }
    Err(Failure::Oversized)
}

pub(crate) async fn initialize(
    agent: &Agent,
    program: &Program,
    dir: &Path,
    args: &[&str],
) -> Result<Handshake, Failure> {
    let mut peer = Peer::spawn(program, dir, args)?;
    Ok(negotiate(agent, &mut peer, false).await?.handshake)
}
