//! A channel is bound to an authenticated host. Delivery to the channel
//! does not prove delivery to the coding agent.
use crate::agent_catalog::AgentCatalog;
use machina_ipc_protocol::{
    CommandFrame, EventFrame, HostSessionSnapshot, SessionError, SessionScope,
};

mod buffer;
mod client;
mod router;
mod server;
mod wire;

pub use buffer::EventHub;
pub use client::{ReconnectOutcome, TransportClient, TransportClientConfig};
pub use router::HostRouter;
pub use server::{ServerHandle, TransportServer, TransportServerConfig};
pub use wire::{
    NextRequestPayload, SnapshotRequestPayload, execution_host_matches, map_transport_error,
    to_platform_host,
};

pub trait HostChannel: AgentCatalog {
    /// Stateful hosts require Start or Resume on this authenticated connection.
    fn owns_attachments(&self) -> bool {
        false
    }

    fn detach(&self, _scope: &SessionScope) -> impl Future<Output = ()> + Send {
        std::future::ready(())
    }

    /// Only the authenticated connection supplies the previous attachment.
    fn resume_attached(
        &self,
        _previous: &SessionScope,
        _command: CommandFrame,
    ) -> impl Future<Output = Result<(), SessionError>> + Send {
        std::future::ready(Err(SessionError::Conflict))
    }

    fn submit(
        &self,
        command: CommandFrame,
    ) -> impl Future<Output = Result<(), SessionError>> + Send;

    /// Return the next live frame or explicitly signal loss of continuity.
    fn next(
        &self,
        scope: &SessionScope,
        after: u32,
    ) -> impl Future<Output = Result<EventFrame, SessionError>> + Send;

    /// Return authoritative read-only state for the currently attached live attempt.
    fn snapshot(
        &self,
        _scope: &SessionScope,
    ) -> impl Future<Output = Result<HostSessionSnapshot, SessionError>> + Send {
        std::future::ready(Err(SessionError::Unsupported))
    }
}
