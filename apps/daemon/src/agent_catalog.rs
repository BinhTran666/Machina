//! Host-local discovery and selection. No secret material crosses this port.
use machina_ipc_protocol::{CatalogQuery, CatalogReply, SessionError};

mod handle_hash;
mod login;
mod probe;
mod profiles;
mod selection;
mod service;

pub use handle_hash::ProfileOwnerDigest;
pub use login::{LoginGuidance, LoginHandoff, LoginTracker, login_command_for};
pub use probe::{
    AdapterAuthState, CatalogProbe, ModelCatalogReport, ProbeObservation, ProbeRequest,
    RuntimeProbe, build_catalog_entry, build_failed_entry,
};
pub use profiles::{
    ProfileKind, ProfileRegistry, ProfileSpec, RegisteredProfile, SavedProfileOwner,
    expected_profile_kind, sanitize_profile_label,
};
pub use selection::{
    LaunchSelection, SessionAuthority, ValidatedLaunch, validate_launch_selection,
};
pub use service::HostAgentCatalog;

pub trait AgentCatalog: Send + Sync {
    fn discover(
        &self,
        query: CatalogQuery,
    ) -> impl Future<Output = Result<CatalogReply, SessionError>> + Send;
}

impl<P: CatalogProbe> AgentCatalog for std::sync::Arc<HostAgentCatalog<P>> {
    async fn discover(&self, query: CatalogQuery) -> Result<CatalogReply, SessionError> {
        self.as_ref().discover(query).await
    }
}
