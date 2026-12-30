//! Mutual HMAC-SHA256 challenge-response handshake bound to version, host, and role.

use crate::{
    auth::{AuthSecret, constant_time_eq, decode_hex_32, encode_hex_32, hmac_sha256, random_nonce},
    error::TransportError,
    frame::{HANDSHAKE_MAX_FRAME_BYTES, read_json_frame, write_json_frame},
};
pub use machina_domain::session::{DistroId, ExecutionHost};
use serde::{Deserialize, Serialize};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncWrite};

const DOMAIN_CLIENT: &[u8] = b"machina-transport-v1\0client\0";
const DOMAIN_SERVER: &[u8] = b"machina-transport-v1\0server\0";
const MAX_SERVER_ID_BYTES: usize = 64;

/// Strict wire representation of [`ExecutionHost`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
pub enum HostWireId {
    Windows {},
    MacOS {},
    Linux {},
    Wsl { distro: String },
}

impl From<&ExecutionHost> for HostWireId {
    fn from(host: &ExecutionHost) -> Self {
        match host {
            ExecutionHost::Windows => Self::Windows {},
            ExecutionHost::MacOS => Self::MacOS {},
            ExecutionHost::Linux => Self::Linux {},
            ExecutionHost::Wsl(distro) => Self::Wsl {
                distro: distro.as_str().to_owned(),
            },
        }
    }
}

impl TryFrom<HostWireId> for ExecutionHost {
    type Error = TransportError;

    fn try_from(value: HostWireId) -> Result<Self, Self::Error> {
        match value {
            HostWireId::Windows {} => Ok(Self::Windows),
            HostWireId::MacOS {} => Ok(Self::MacOS),
            HostWireId::Linux {} => Ok(Self::Linux),
            HostWireId::Wsl { distro } => DistroId::new(distro)
                .map(Self::Wsl)
                .map_err(|_| TransportError::InvalidFrame),
        }
    }
}

/// Authorized peer role. Preview/picker contexts have no valid role variant.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ClientRole {
    Shell,
    Relay,
}

impl ClientRole {
    fn parse_wire(raw: &str) -> Result<Self, TransportError> {
        match raw {
            "shell" => Ok(Self::Shell),
            "relay" => Ok(Self::Relay),
            _ => Err(TransportError::Unauthorized),
        }
    }

    fn as_wire_str(self) -> &'static str {
        match self {
            Self::Shell => "shell",
            Self::Relay => "relay",
        }
    }
}

#[derive(Clone)]
pub struct HandshakeConfig {
    pub protocol_version: u16,
    pub expected_host: ExecutionHost,
    pub secret: AuthSecret,
    pub role: ClientRole,
    pub timeout: Duration,
}

#[derive(Clone)]
pub struct ServerHandshakeConfig {
    pub protocol_version: u16,
    pub bound_host: ExecutionHost,
    pub server_id: String,
    pub secret: AuthSecret,
    pub allowed_roles: Vec<ClientRole>,
    pub timeout: Duration,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HandshakeReceipt {
    pub protocol_version: u16,
    pub host: ExecutionHost,
    pub server_id: String,
    pub client_role: ClientRole,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ServerChallenge {
    protocol_version: u16,
    host: HostWireId,
    server_nonce: String,
    server_id: String,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ClientAuth {
    protocol_version: u16,
    expected_host: HostWireId,
    client_nonce: String,
    client_role: String,
    mac: String,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ServerConfirm {
    mac: String,
}

pub async fn client_handshake<S: AsyncRead + AsyncWrite + Unpin>(
    stream: &mut S,
    config: &HandshakeConfig,
) -> Result<HandshakeReceipt, TransportError> {
    tokio::time::timeout(config.timeout, run_client_handshake(stream, config))
        .await
        .map_err(|_| TransportError::Timeout)?
}

pub async fn server_handshake<S: AsyncRead + AsyncWrite + Unpin>(
    stream: &mut S,
    config: &ServerHandshakeConfig,
) -> Result<HandshakeReceipt, TransportError> {
    tokio::time::timeout(config.timeout, run_server_handshake(stream, config))
        .await
        .map_err(|_| TransportError::Timeout)?
}

async fn run_client_handshake<S: AsyncRead + AsyncWrite + Unpin>(
    stream: &mut S,
    config: &HandshakeConfig,
) -> Result<HandshakeReceipt, TransportError> {
    let challenge: ServerChallenge = read_json_frame(stream, HANDSHAKE_MAX_FRAME_BYTES).await?;
    if challenge.protocol_version != config.protocol_version {
        return Err(TransportError::IncompatibleProtocol);
    }
    let host = ExecutionHost::try_from(challenge.host)?;
    if host != config.expected_host {
        return Err(TransportError::HostMismatch);
    }
    validate_server_id(&challenge.server_id)?;
    let server_nonce = decode_hex_32(&challenge.server_nonce)?;
    let client_nonce = random_nonce()?;
    let client_mac = compute_client_mac(
        &config.secret,
        config.protocol_version,
        &host,
        &challenge.server_id,
        &server_nonce,
        &client_nonce,
        config.role,
    );
    let auth = ClientAuth {
        protocol_version: config.protocol_version,
        expected_host: HostWireId::from(&config.expected_host),
        client_nonce: encode_hex_32(&client_nonce),
        client_role: config.role.as_wire_str().to_owned(),
        mac: encode_hex_32(&client_mac),
    };
    write_json_frame(stream, &auth, HANDSHAKE_MAX_FRAME_BYTES).await?;

    let confirm: ServerConfirm = read_json_frame(stream, HANDSHAKE_MAX_FRAME_BYTES).await?;
    let provided = decode_hex_32(&confirm.mac)?;
    let expected = compute_server_mac(
        &config.secret,
        config.protocol_version,
        &host,
        &challenge.server_id,
        &server_nonce,
        &client_nonce,
    );
    if !constant_time_eq(&provided, &expected) {
        return Err(TransportError::AuthenticationFailed);
    }
    Ok(HandshakeReceipt {
        protocol_version: config.protocol_version,
        host,
        server_id: challenge.server_id,
        client_role: config.role,
    })
}

async fn run_server_handshake<S: AsyncRead + AsyncWrite + Unpin>(
    stream: &mut S,
    config: &ServerHandshakeConfig,
) -> Result<HandshakeReceipt, TransportError> {
    validate_server_id(&config.server_id)?;
    let server_nonce = random_nonce()?;
    let challenge = ServerChallenge {
        protocol_version: config.protocol_version,
        host: HostWireId::from(&config.bound_host),
        server_nonce: encode_hex_32(&server_nonce),
        server_id: config.server_id.clone(),
    };
    write_json_frame(stream, &challenge, HANDSHAKE_MAX_FRAME_BYTES).await?;

    let auth: ClientAuth = read_json_frame(stream, HANDSHAKE_MAX_FRAME_BYTES).await?;
    if auth.protocol_version != config.protocol_version {
        return Err(TransportError::IncompatibleProtocol);
    }
    let expected_host = ExecutionHost::try_from(auth.expected_host)?;
    if expected_host != config.bound_host {
        return Err(TransportError::HostMismatch);
    }
    let role = ClientRole::parse_wire(&auth.client_role)?;
    if !config.allowed_roles.contains(&role) {
        return Err(TransportError::Unauthorized);
    }
    let client_nonce = decode_hex_32(&auth.client_nonce)?;
    let provided = decode_hex_32(&auth.mac)?;
    let expected_client_mac = compute_client_mac(
        &config.secret,
        config.protocol_version,
        &config.bound_host,
        &config.server_id,
        &server_nonce,
        &client_nonce,
        role,
    );
    if !constant_time_eq(&provided, &expected_client_mac) {
        return Err(TransportError::AuthenticationFailed);
    }
    let confirm = ServerConfirm {
        mac: encode_hex_32(&compute_server_mac(
            &config.secret,
            config.protocol_version,
            &config.bound_host,
            &config.server_id,
            &server_nonce,
            &client_nonce,
        )),
    };
    write_json_frame(stream, &confirm, HANDSHAKE_MAX_FRAME_BYTES).await?;
    Ok(HandshakeReceipt {
        protocol_version: config.protocol_version,
        host: config.bound_host.clone(),
        server_id: config.server_id.clone(),
        client_role: role,
    })
}

fn validate_server_id(server_id: &str) -> Result<(), TransportError> {
    if server_id.is_empty()
        || server_id.len() > MAX_SERVER_ID_BYTES
        || server_id.trim() != server_id
        || server_id.chars().any(char::is_control)
    {
        return Err(TransportError::InvalidFrame);
    }
    Ok(())
}

fn compute_client_mac(
    secret: &AuthSecret,
    protocol_version: u16,
    host: &ExecutionHost,
    server_id: &str,
    server_nonce: &[u8; 32],
    client_nonce: &[u8; 32],
    role: ClientRole,
) -> [u8; 32] {
    let mut msg = Vec::with_capacity(160);
    msg.extend_from_slice(DOMAIN_CLIENT);
    msg.extend_from_slice(&protocol_version.to_be_bytes());
    append_canonical_host(&mut msg, host);
    append_len_prefixed(&mut msg, server_id.as_bytes());
    msg.extend_from_slice(server_nonce);
    msg.extend_from_slice(client_nonce);
    msg.extend_from_slice(role.as_wire_str().as_bytes());
    hmac_sha256(secret.as_bytes(), &msg)
}

fn compute_server_mac(
    secret: &AuthSecret,
    protocol_version: u16,
    host: &ExecutionHost,
    server_id: &str,
    server_nonce: &[u8; 32],
    client_nonce: &[u8; 32],
) -> [u8; 32] {
    let mut msg = Vec::with_capacity(144);
    msg.extend_from_slice(DOMAIN_SERVER);
    msg.extend_from_slice(&protocol_version.to_be_bytes());
    append_canonical_host(&mut msg, host);
    append_len_prefixed(&mut msg, server_id.as_bytes());
    msg.extend_from_slice(server_nonce);
    msg.extend_from_slice(client_nonce);
    hmac_sha256(secret.as_bytes(), &msg)
}

fn append_canonical_host(buf: &mut Vec<u8>, host: &ExecutionHost) {
    match host {
        ExecutionHost::Windows => buf.extend_from_slice(b"windows\0"),
        ExecutionHost::MacOS => buf.extend_from_slice(b"macos\0"),
        ExecutionHost::Linux => buf.extend_from_slice(b"linux\0"),
        ExecutionHost::Wsl(distro) => {
            buf.extend_from_slice(b"wsl\0");
            append_len_prefixed(buf, distro.as_str().as_bytes());
        }
    }
}

fn append_len_prefixed(buf: &mut Vec<u8>, bytes: &[u8]) {
    let len = u32::try_from(bytes.len()).unwrap_or(u32::MAX);
    buf.extend_from_slice(&len.to_be_bytes());
    buf.extend_from_slice(bytes);
}
