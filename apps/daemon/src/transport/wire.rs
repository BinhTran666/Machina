//! Wire helpers and closed error mappings for daemon transport.

use machina_ipc_protocol::{
    ExecutionHost as WireHost, ProtocolVersion, SessionError, SessionScope,
};
use machina_platform::{ExecutionHost as PlatformHost, TransportError};
use serde::{Deserialize, Serialize};

/// Typed payload carried by [`machina_platform::RpcOperation::CancelNext`] / `Next`.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NextRequestPayload {
    pub scope: SessionScope,
    pub after: u32,
}

/// Typed payload carried by [`machina_platform::RpcOperation::Snapshot`].
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SnapshotRequestPayload {
    pub protocol_version: ProtocolVersion,
    pub scope: SessionScope,
}

#[must_use]
pub fn map_transport_error(err: TransportError) -> SessionError {
    match err {
        TransportError::InvalidFrame | TransportError::FrameTooLarge => SessionError::Invalid,
        TransportError::IncompatibleProtocol => SessionError::Unsupported,
        TransportError::HostMismatch => SessionError::Stale,
        TransportError::AuthenticationFailed | TransportError::Unauthorized => {
            SessionError::AuthenticationRequired
        }
        TransportError::Disconnected | TransportError::Io | TransportError::TransientIo => {
            SessionError::Unavailable
        }
        TransportError::InterruptedInFlight | TransportError::Cancelled => {
            SessionError::Interrupted
        }
        TransportError::Timeout => SessionError::Timeout,
    }
}

#[must_use]
pub fn to_platform_host(wire: &WireHost) -> PlatformHost {
    match wire {
        WireHost::Windows {} => PlatformHost::Windows,
        WireHost::MacOS {} => PlatformHost::MacOS,
        WireHost::Linux {} => PlatformHost::Linux,
        WireHost::Wsl { distro } => PlatformHost::Wsl(distro.0.clone()),
    }
}

#[must_use]
pub fn execution_host_matches(wire: &WireHost, bound: &PlatformHost) -> bool {
    match (wire, bound) {
        (WireHost::Windows {}, PlatformHost::Windows)
        | (WireHost::MacOS {}, PlatformHost::MacOS)
        | (WireHost::Linux {}, PlatformHost::Linux) => true,
        (WireHost::Wsl { distro }, PlatformHost::Wsl(expected)) => &distro.0 == expected,
        (
            WireHost::Windows {} | WireHost::MacOS {} | WireHost::Linux {} | WireHost::Wsl { .. },
            PlatformHost::Windows
            | PlatformHost::MacOS
            | PlatformHost::Linux
            | PlatformHost::Wsl(_),
        ) => false,
    }
}
