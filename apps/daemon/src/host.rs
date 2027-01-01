//! Single-worktree execution host configured exclusively by its native launcher.
use crate::{
    acp_driver::{Driver, capabilities},
    agent_catalog::{HostAgentCatalog, ProfileSpec, RuntimeProbe, expected_profile_kind},
    agent_sessions::{AgentSessionService, SupervisorConfig, SystemClock},
    session_journal::SqliteSessionJournal,
    transport::{TransportServer, TransportServerConfig, to_platform_host},
};
use machina_acp_runtime::{AGENTS, Adapter, Host, Tools};
use machina_ipc_protocol::{DistroId, ExecutionHost, ProviderId, SessionError, WorktreeId};
use machina_platform::{AuthSecret, ClientRole, DEFAULT_MAX_FRAME_BYTES, LocalEndpoint};
use std::{path::PathBuf, sync::Arc, time::Duration};

/// Only reviewed runtime definitions can be selected. All paths and optional
/// policy limits are supplied by the native launcher, never the worktree.
fn configured_catalog(
    host: &ExecutionHost,
) -> Result<Arc<HostAgentCatalog<RuntimeProbe>>, SessionError> {
    let catalog = Arc::new(HostAgentCatalog::new(RuntimeProbe, Duration::from_secs(10)));
    let mut configured = false;
    for &agent in AGENTS {
        let key = format!("MACHINA_{}", agent.id.to_ascii_uppercase());
        if std::env::var_os(&key).is_none() {
            continue;
        }
        let cli = path(&key)?;
        if !cli.is_file() {
            return Err(SessionError::Invalid);
        }
        let mut tools = Tools {
            cli,
            ..Tools::default()
        };
        if matches!(agent.adapter, Adapter::External { .. }) {
            tools.adapter = optional_path(&format!("{key}_ADAPTER"))?;
            tools.adapter_script = optional_path(&format!("{key}_ADAPTER_SCRIPT"))?;
        }
        let provider =
            ProviderId::try_from(agent.id.to_owned()).map_err(|_| SessionError::Invalid)?;
        let kind = expected_profile_kind(&provider).ok_or(SessionError::Unsupported)?;
        let policy = match std::env::var_os(format!("{key}_CAPABILITIES")) {
            Some(raw) => capabilities().intersect(
                serde_json::from_str(raw.to_str().ok_or(SessionError::Invalid)?)
                    .map_err(|_| SessionError::Invalid)?,
            ),
            None => capabilities(),
        };
        let label = match agent.id {
            "opencode" => "OpenCode",
            "codex" => "Codex",
            "claude" => "Claude Code",
            "agy" => "Antigravity",
            _ => return Err(SessionError::Unsupported),
        };
        catalog.register_profile(
            ProfileSpec::new(host.clone(), provider, kind, "default")?
                .with_label(label)
                .with_default(true)
                .with_tools(tools)
                .with_policy(policy),
        )?;
        configured = true;
    }
    if !configured {
        return Err(SessionError::Invalid);
    }
    Ok(catalog)
}

fn optional_path(key: &str) -> Result<Option<PathBuf>, SessionError> {
    std::env::var_os(key).map(|_| path(key)).transpose()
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

    if !directory.is_dir() {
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
    let catalog = configured_catalog(&host)?;
    let mut config = SupervisorConfig::for_host(host.clone());
    config.allowed_worktrees = Some([id.0].into());
    config.policy_capabilities = capabilities();
    let journal = SqliteSessionJournal::open_for_host(path("MACHINA_DATABASE")?, (&host).into())?;
    let service = Arc::new(
        AgentSessionService::new(
            config,
            catalog.clone(),
            Driver::new(catalog, directory),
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
