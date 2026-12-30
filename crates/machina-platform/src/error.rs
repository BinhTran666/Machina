//! Closed transport error codes with static, non-sensitive diagnostics.

use std::fmt;

/// Closed failure categories returned by local transport, framing, and auth.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TransportError {
    InvalidFrame,
    FrameTooLarge,
    IncompatibleProtocol,
    HostMismatch,
    AuthenticationFailed,
    Unauthorized,
    Disconnected,
    InterruptedInFlight,
    Timeout,
    Io,
    TransientIo,
    Cancelled,
}

impl TransportError {
    fn as_str(self) -> &'static str {
        match self {
            Self::InvalidFrame => "invalid transport frame",
            Self::FrameTooLarge => "transport frame exceeds maximum size",
            Self::IncompatibleProtocol => "incompatible transport protocol version",
            Self::HostMismatch => "execution host identity mismatch",
            Self::AuthenticationFailed => "transport authentication failed",
            Self::Unauthorized => "transport client is not authorized",
            Self::Disconnected => "transport disconnected",
            Self::InterruptedInFlight => "transport disconnected while request was in flight",
            Self::Timeout => "transport operation timed out",
            Self::Io => "transport I/O failed",
            Self::TransientIo => "temporary transport I/O failure",
            Self::Cancelled => "transport request cancelled",
        }
    }
}

impl fmt::Display for TransportError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl std::error::Error for TransportError {}
