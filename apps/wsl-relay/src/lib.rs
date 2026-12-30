//! Authenticated, host-bound Windows-to-WSL2 transport relay.

mod config;
mod inspect;
mod relay;

pub use config::{RelayConfig, WslLaunchSpec};
pub use inspect::{verify_request_packet, verify_response_packet};
pub use relay::{
    BoxedRelayStream, LocalEndpointUpstream, RelayHandle, RelayStream, SubprocessBridgeUpstream,
    UpstreamConnector, WslRelay, serve_stdio_bridge,
};
