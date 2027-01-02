//! Version and host-identity envelope checks. The relay never inspects
//! providers, models, capabilities, commands, or permission decisions.

use machina_ipc_protocol::{PROTOCOL_VERSION, SessionError};
use machina_platform::{
    CancelNextPayload, DistroId, ExecutionHost, HostWireId, RequestPacket, ResponsePacket,
    RpcOperation,
};
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HostFieldEnvelope {
    protocol_version: u16,
    host: HostWireId,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct InnerScopeHost {
    host: HostWireId,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ScopeHostEnvelope {
    protocol_version: u16,
    scope: InnerScopeHost,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NextScopeHostEnvelope {
    scope: InnerScopeHost,
}

/// Validates envelope version, bound WSL distro, and inner host field only.
/// Raw payload bytes are left untouched for verbatim forwarding.
pub fn verify_request_packet(
    packet: &RequestPacket,
    bound_distro: &DistroId,
) -> Result<(), SessionError> {
    if packet.protocol_version != PROTOCOL_VERSION {
        return Err(SessionError::Unsupported);
    }
    let expected = ExecutionHost::Wsl(bound_distro.clone());
    if packet.host != expected {
        return Err(SessionError::Stale);
    }

    match packet.operation {
        RpcOperation::Discover => {
            let env: HostFieldEnvelope =
                serde_json::from_slice(&packet.payload).map_err(|_| SessionError::Invalid)?;
            check_inner_host(env.protocol_version, env.host, &expected)
        }
        RpcOperation::Submit => {
            let env: ScopeHostEnvelope =
                serde_json::from_slice(&packet.payload).map_err(|_| SessionError::Invalid)?;
            check_inner_host(env.protocol_version, env.scope.host, &expected)
        }
        RpcOperation::Next => {
            let env: NextScopeHostEnvelope =
                serde_json::from_slice(&packet.payload).map_err(|_| SessionError::Invalid)?;
            check_host(env.scope.host, &expected)
        }
        RpcOperation::CancelNext => {
            let _cancel: CancelNextPayload =
                serde_json::from_slice(&packet.payload).map_err(|_| SessionError::Invalid)?;
            Ok(())
        }
        RpcOperation::Snapshot => {
            let env: ScopeHostEnvelope =
                serde_json::from_slice(&packet.payload).map_err(|_| SessionError::Invalid)?;
            check_inner_host(env.protocol_version, env.scope.host, &expected)
        }
    }
}

pub fn verify_response_packet(
    packet: &ResponsePacket,
    bound_distro: &DistroId,
) -> Result<(), SessionError> {
    if packet.protocol_version != PROTOCOL_VERSION {
        return Err(SessionError::Unsupported);
    }
    let expected = ExecutionHost::Wsl(bound_distro.clone());
    if packet.host != expected {
        return Err(SessionError::Stale);
    }
    Ok(())
}

fn check_host(wire_host: HostWireId, expected: &ExecutionHost) -> Result<(), SessionError> {
    let parsed = ExecutionHost::try_from(wire_host).map_err(|_| SessionError::Invalid)?;
    if &parsed != expected {
        return Err(SessionError::Stale);
    }
    Ok(())
}

fn check_inner_host(
    version: u16,
    wire_host: HostWireId,
    expected: &ExecutionHost,
) -> Result<(), SessionError> {
    if version != PROTOCOL_VERSION {
        return Err(SessionError::Unsupported);
    }
    check_host(wire_host, expected)
}
