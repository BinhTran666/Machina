//! Discovery probe port, runtime adapter, and exhaustive catalog entry projection.
use super::profiles::{ProfileKind, RegisteredProfile};
use machina_acp_runtime::{AGENTS, Account, Adapter, Diagnostics, Failure, Findings, Host, Tools};
use machina_ipc_protocol::{
    AccountState, AdapterSource, Availability, Capabilities, CatalogEntry, ExecutionHost,
    ModelOption, ProfileId, ProviderId, WorktreeId,
};
use std::{collections::HashSet, fmt, time::Duration};

/// Authentication status reported specifically for the ACP adapter channel.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AdapterAuthState {
    Unverified,
    Verified,
    Rejected,
    Unsupported,
}

/// Capabilities and model options returned by a model catalog probe.
#[derive(Clone, PartialEq, Eq)]
pub struct ModelCatalogReport {
    pub capabilities: Capabilities,
    pub models: Vec<ModelOption>,
}

/// Request handed to a host-local [`CatalogProbe`] implementation.
#[derive(Clone)]
pub struct ProbeRequest {
    pub host: ExecutionHost,
    pub worktree_id: WorktreeId,
    pub provider_id: ProviderId,
    pub profile_id: ProfileId,
    pub kind: ProfileKind,
    pub tools: Tools,
    pub budget: Duration,
}

impl fmt::Debug for ProbeRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ProbeRequest")
            .field("host", &self.host)
            .field("worktree_id", &self.worktree_id)
            .field("provider_id", &self.provider_id)
            .field("profile_id", &self.profile_id)
            .field("kind", &self.kind)
            .field("tools", &"<redacted>")
            .field("budget", &self.budget)
            .finish()
    }
}

/// Combined diagnostic findings and optional model listing from one probe run.
pub struct ProbeObservation {
    pub findings: Findings,
    pub adapter_auth: AdapterAuthState,
    pub supported: Capabilities,
    pub catalog: Result<ModelCatalogReport, Failure>,
}

/// Host-local discovery port implemented by the runtime adapter or controlled test fakes.
pub trait CatalogProbe: Send + Sync {
    fn probe(
        &self,
        request: ProbeRequest,
    ) -> impl Future<Output = Result<ProbeObservation, Failure>> + Send;
}

/// Default execution-host probe delegating to `machina-acp-runtime` diagnostics.
/// Never starts login, collects credentials, or probes a foreign host.
#[derive(Default)]
pub struct RuntimeProbe;

fn to_runtime_host(host: &ExecutionHost) -> Host {
    match host {
        ExecutionHost::Windows {} => Host::Windows,
        ExecutionHost::MacOS {} => Host::MacOS,
        ExecutionHost::Linux {} => Host::Linux,
        ExecutionHost::Wsl { distro } => Host::Wsl(distro.0.as_str().into()),
    }
}

impl CatalogProbe for RuntimeProbe {
    async fn probe(&self, request: ProbeRequest) -> Result<ProbeObservation, Failure> {
        let Some(&agent) = AGENTS
            .iter()
            .find(|agent| agent.id == request.provider_id.0.as_str())
        else {
            return Err(Failure::Unsupported);
        };
        let target = to_runtime_host(&request.host);
        if target != Host::local() {
            return Err(Failure::WrongHost);
        }
        let mut diagnostics = Diagnostics::default();
        let report = diagnostics
            .begin(target, agent, request.tools)
            .run(request.budget)
            .await?;
        // Only the client operations implemented for ACP v1 are available after
        // negotiation. Profile policy further restricts them in build_catalog_entry.
        let supported = if report.findings.handshake.is_ok() {
            crate::acp_driver::capabilities()
        } else {
            Capabilities::default()
        };
        // ACP initialize alone never verifies adapter auth or live model availability.
        Ok(ProbeObservation {
            findings: report.findings,
            adapter_auth: AdapterAuthState::Unverified,
            supported,
            catalog: Err(Failure::Unsupported),
        })
    }
}

fn map_installation_failure(error: Failure) -> Availability {
    match error {
        Failure::MissingExecutable => Availability::Missing,
        Failure::UnknownVersion | Failure::IncompatibleProtocol => Availability::Incompatible,
        Failure::Unsupported => Availability::Unsupported,
        Failure::NotChecked | Failure::Cancelled => Availability::Unverified,
        Failure::UnexpectedAdapter
        | Failure::MissingAdapter
        | Failure::UnsafePath
        | Failure::Unavailable
        | Failure::Malformed
        | Failure::Oversized
        | Failure::UnmatchedResponse
        | Failure::Rejected
        | Failure::AuthenticationRequired
        | Failure::Exited
        | Failure::Timeout
        | Failure::WrongHost
        | Failure::WrongSession
        | Failure::Busy
        | Failure::StaleRequest => Availability::Unavailable,
    }
}

fn map_account_failure(error: Failure) -> AccountState {
    match error {
        Failure::Unsupported => AccountState::Unsupported,
        Failure::NotChecked
        | Failure::UnexpectedAdapter
        | Failure::MissingExecutable
        | Failure::MissingAdapter
        | Failure::UnsafePath
        | Failure::Unavailable
        | Failure::UnknownVersion
        | Failure::IncompatibleProtocol
        | Failure::Malformed
        | Failure::Oversized
        | Failure::UnmatchedResponse
        | Failure::Rejected
        | Failure::AuthenticationRequired
        | Failure::Exited
        | Failure::Cancelled
        | Failure::Timeout
        | Failure::WrongHost
        | Failure::WrongSession
        | Failure::Busy
        | Failure::StaleRequest => AccountState::Unknown,
    }
}

fn map_adapter_failure(error: Failure) -> (Availability, AccountState) {
    match error {
        Failure::AuthenticationRequired | Failure::Rejected => {
            (Availability::Unverified, AccountState::SignedOut)
        }
        Failure::MissingAdapter | Failure::MissingExecutable => {
            (Availability::Missing, AccountState::Unknown)
        }
        Failure::IncompatibleProtocol | Failure::UnknownVersion | Failure::UnexpectedAdapter => {
            (Availability::Incompatible, AccountState::Unknown)
        }
        Failure::Unsupported => (Availability::Unsupported, AccountState::Unknown),
        Failure::NotChecked | Failure::Cancelled => {
            (Availability::Unverified, AccountState::Unknown)
        }
        Failure::UnsafePath
        | Failure::Unavailable
        | Failure::Malformed
        | Failure::Oversized
        | Failure::UnmatchedResponse
        | Failure::Exited
        | Failure::Timeout
        | Failure::WrongHost
        | Failure::WrongSession
        | Failure::Busy
        | Failure::StaleRequest => (Availability::Unavailable, AccountState::Unknown),
    }
}

fn map_adapter_auth(state: AdapterAuthState) -> AccountState {
    match state {
        AdapterAuthState::Verified => AccountState::SignedIn,
        AdapterAuthState::Unverified => AccountState::Unknown,
        AdapterAuthState::Unsupported => AccountState::Unsupported,
        AdapterAuthState::Rejected => AccountState::SignedOut,
    }
}

fn deduplicate_models(models: &[ModelOption], allow_effort: bool) -> Vec<ModelOption> {
    let mut seen_models = HashSet::new();
    let mut output = Vec::with_capacity(models.len());
    for option in models {
        if !seen_models.insert(option.model_id.0.as_str().to_owned()) {
            continue;
        }
        let efforts = if allow_effort {
            let mut seen_efforts = HashSet::new();
            option
                .efforts
                .iter()
                .filter(|effort| !effort.trim().is_empty())
                .filter(|effort| seen_efforts.insert((*effort).clone()))
                .cloned()
                .collect()
        } else {
            Vec::new()
        };
        output.push(ModelOption {
            model_id: option.model_id.clone(),
            efforts,
        });
    }
    output
}

fn project_capabilities_and_models(
    profile_policy: Capabilities,
    installation: &Availability,
    adapter: &Availability,
    account: &AccountState,
    adapter_account: &AccountState,
    observation: &ProbeObservation,
) -> (Capabilities, Vec<ModelOption>) {
    let runtime_ready = matches!(installation, Availability::Ready)
        && matches!(adapter, Availability::Ready)
        && !matches!(
            account,
            AccountState::SignedOut | AccountState::Pending | AccountState::Unknown
        )
        && !matches!(
            adapter_account,
            AccountState::SignedOut | AccountState::Pending
        );
    if !runtime_ready {
        return (Capabilities::default(), Vec::new());
    }

    match &observation.catalog {
        Ok(report) => {
            let effective = observation
                .supported
                .intersect(report.capabilities)
                .intersect(profile_policy);
            let models = if effective.model_selection {
                deduplicate_models(&report.models, effective.effort)
            } else {
                Vec::new()
            };
            (effective, models)
        }
        Err(Failure::Unsupported) => {
            let mut effective = observation.supported.intersect(profile_policy);
            effective.model_selection = false;
            effective.effort = false;
            (effective, Vec::new())
        }
        Err(
            Failure::NotChecked
            | Failure::UnexpectedAdapter
            | Failure::MissingExecutable
            | Failure::MissingAdapter
            | Failure::UnsafePath
            | Failure::Unavailable
            | Failure::UnknownVersion
            | Failure::IncompatibleProtocol
            | Failure::Malformed
            | Failure::Oversized
            | Failure::UnmatchedResponse
            | Failure::Rejected
            | Failure::AuthenticationRequired
            | Failure::Exited
            | Failure::Cancelled
            | Failure::Timeout
            | Failure::WrongHost
            | Failure::WrongSession
            | Failure::Busy
            | Failure::StaleRequest,
        ) => {
            let mut effective = observation.supported.intersect(profile_policy);
            effective.effort = false;
            (effective, Vec::new())
        }
    }
}

/// Maps a single profile's runtime findings and model listing into a protocol [`CatalogEntry`].
#[must_use]
pub fn build_catalog_entry(
    profile: &RegisteredProfile,
    observation: &ProbeObservation,
    pending_login: bool,
) -> CatalogEntry {
    let findings = &observation.findings;
    let (installation, cli_version) = match &findings.installation {
        Ok(version) => (Availability::Ready, Some(version.to_string())),
        Err(error) => (map_installation_failure(*error), None),
    };
    let account = if pending_login {
        AccountState::Pending
    } else {
        match &findings.account {
            Ok(Account::SignedIn) => AccountState::SignedIn,
            Ok(Account::SignedOut) => AccountState::SignedOut,
            Ok(Account::Unknown) => AccountState::Unknown,
            Err(error) => map_account_failure(*error),
        }
    };
    let source = match findings.adapter {
        Adapter::BuiltIn { .. } => AdapterSource::BuiltIn,
        Adapter::External { .. } => AdapterSource::External,
    };
    let (adapter, adapter_version, adapter_account) = match &findings.handshake {
        Ok(handshake) => (
            Availability::Ready,
            handshake.version.as_ref().map(ToString::to_string),
            map_adapter_auth(observation.adapter_auth),
        ),
        Err(error) => {
            let (availability, auth) = map_adapter_failure(*error);
            (availability, None, auth)
        }
    };
    let (capabilities, models) = project_capabilities_and_models(
        profile.policy,
        &installation,
        &adapter,
        &account,
        &adapter_account,
        observation,
    );

    CatalogEntry {
        provider_id: profile.provider_id.clone(),
        profile_id: profile.id,
        profile_label: profile.label.clone(),
        installation,
        cli_version,
        account,
        source,
        adapter,
        adapter_version,
        adapter_account,
        capabilities,
        models,
    }
}

/// Builds a degraded entry when probing one provider fails or times out so healthy
/// providers on the same host remain selectable.
#[must_use]
pub fn build_failed_entry(
    profile: &RegisteredProfile,
    error: Failure,
    pending_login: bool,
) -> CatalogEntry {
    let source = match AGENTS
        .iter()
        .find(|agent| agent.id == profile.provider_id.0.as_str())
    {
        Some(agent) => match agent.adapter {
            Adapter::BuiltIn { .. } => AdapterSource::BuiltIn,
            Adapter::External { .. } => AdapterSource::External,
        },
        None => AdapterSource::External,
    };
    let (adapter, adapter_account) = map_adapter_failure(error);
    let account = if pending_login {
        AccountState::Pending
    } else {
        map_account_failure(error)
    };
    CatalogEntry {
        provider_id: profile.provider_id.clone(),
        profile_id: profile.id,
        profile_label: profile.label.clone(),
        installation: map_installation_failure(error),
        cli_version: None,
        account,
        source,
        adapter,
        adapter_version: None,
        adapter_account,
        capabilities: Capabilities::default(),
        models: Vec::new(),
    }
}
