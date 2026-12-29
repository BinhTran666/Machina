//! Host-local discovery and selection. No secret material crosses this port.
use machina_ipc_protocol::{CatalogQuery, CatalogReply, SessionError};

pub trait AgentCatalog: Send + Sync {
    fn discover(
        &self,
        query: CatalogQuery,
    ) -> impl Future<Output = Result<CatalogReply, SessionError>> + Send;
}
