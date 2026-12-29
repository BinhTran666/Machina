//! A channel is bound to an authenticated host. Delivery to the channel
//! does not prove delivery to the coding agent.
use crate::agent_catalog::AgentCatalog;
use machina_ipc_protocol::{CommandFrame, EventFrame, SessionError, SessionScope};

pub trait HostChannel: AgentCatalog {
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
}
