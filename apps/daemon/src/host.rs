//! Single-worktree execution host configured exclusively by its native launcher.
use crate::{
    acp_driver::{Driver, capabilities},
    agent_catalog::{
        CatalogProbe, HostAgentCatalog, ProbeObservation, ProbeRequest, ProfileKind, ProfileSpec,
        RuntimeProbe,
    },
    agent_sessions::{AgentSessionService, SupervisorConfig, SystemClock},
    session_journal::SqliteSessionJournal,
    transport::{TransportServer, TransportServerConfig, to_platform_host},
};
use machina_acp_runtime::{Failure, Host, OPENCODE, Tools};
use machina_ipc_protocol::{DistroId, ExecutionHost, ProviderId, SessionError, WorktreeId};
use machina_platform::{AuthSecret, ClientRole, DEFAULT_MAX_FRAME_BYTES, LocalEndpoint};
use std::{path::PathBuf, sync::Arc, time::Duration};

struct LocalProbe;
impl CatalogProbe for LocalProbe {
    async fn probe(&self, request: ProbeRequest) -> Result<ProbeObservation, Failure> {
        let mut observation = RuntimeProbe.probe(request).await?;
        // These are implemented by this driver. No inferred login or model list.
        observation.supported = capabilities();
        Ok(observation)
    }
}

fn path(key: &str) -> Result<PathBuf, SessionError> {
    std::env::var_os(key)
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .ok_or(SessionError::Invalid)
}

fn local_host() -> Result<ExecutionHost, SessionError> {
    Ok(match Host::local() {
        Host::Windows => ExecutionHost::Windows {},
        Host::MacOS => ExecutionHost::MacOS {},
        Host::Linux => ExecutionHost::Linux {},
        Host::Wsl(name) => ExecutionHost::Wsl {
            distro: DistroId::try_from(name.into_string().map_err(|_| SessionError::Invalid)?)
                .map_err(|_| SessionError::Invalid)?,
        },
    })
}

pub async fn serve(supervised: bool) -> Result<(), SessionError> {
    let host = local_host()?;
    let directory = path("MACHINA_WORKTREE")?
        .canonicalize()
        .map_err(|_| SessionError::Invalid)?;
    let cli = path("MACHINA_OPENCODE")?;
    if !directory.is_dir() || !cli.is_file() {
        return Err(SessionError::Invalid);
    }
    let id = WorktreeId::try_from(
        std::env::var("MACHINA_WORKTREE_ID").map_err(|_| SessionError::Invalid)?,
    )
    .map_err(|_| SessionError::Invalid)?;
    let endpoint = LocalEndpoint::from_raw(
        std::env::var("MACHINA_ENDPOINT").map_err(|_| SessionError::Invalid)?,
    )
    .map_err(|_| SessionError::Invalid)?;
    let secret = AuthSecret::read_private_file(&path("MACHINA_SECRET_FILE")?)
        .map_err(|_| SessionError::AuthenticationRequired)?;
    let tools = Tools {
        cli,
        ..Tools::default()
    };
    let catalog = HostAgentCatalog::new(LocalProbe, Duration::from_secs(10));
    let provider =
        ProviderId::try_from(OPENCODE.id.to_owned()).map_err(|_| SessionError::Invalid)?;
    catalog.register_profile(
        ProfileSpec::new(
            host.clone(),
            provider,
            ProfileKind::ProviderChoice,
            "default",
        )?
        .with_label("OpenCode")
        .with_default(true)
        .with_tools(tools.clone())
        .with_policy(capabilities()),
    )?;
    let mut config = SupervisorConfig::for_host(host.clone());
    config.allowed_worktrees = Some([id.0].into());
    config.policy_capabilities = capabilities();
    let journal = SqliteSessionJournal::open_for_host(path("MACHINA_DATABASE")?, (&host).into())?;
    let service = Arc::new(
        AgentSessionService::new(
            config,
            catalog,
            Driver::new(tools, directory),
            journal,
            SystemClock::new(),
        )
        .with_managed_host(),
    );
    let server = TransportServer::bind_local(
        endpoint,
        TransportServerConfig {
            bound_host: to_platform_host(&host),
            secret,
            allowed_roles: vec![ClientRole::Shell],
            max_frame_bytes: DEFAULT_MAX_FRAME_BYTES,
            handshake_timeout: Duration::from_secs(5),
            write_timeout: Duration::from_secs(5),
            max_connections: 16,
            max_outbound_queue: 128,
            max_in_flight_per_connection: 128,
            replay_buffer_capacity: 256,
            max_sessions: 128,
        },
        service.clone(),
    )
    .map_err(|_| SessionError::Unavailable)?;
    let stop = async {
        if supervised {
            println!("ready");
            tokio::task::spawn_blocking(|| std::io::stdin().read_line(&mut String::new()))
                .await
                .map_err(|_| SessionError::Unavailable)?
                .map_err(|_| SessionError::Unavailable)?;
        } else {
            tokio::signal::ctrl_c()
                .await
                .map_err(|_| SessionError::Unavailable)?;
        }
        Ok(())
    };
    let result = tokio::select! {
        result=stop=>result,
        result=service.drive()=>result,
    };
    server.shutdown().await;
    service.disconnect_host().await?;
    result
}
