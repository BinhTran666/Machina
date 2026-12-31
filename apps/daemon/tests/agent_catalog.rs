//! Integration tests for host-local agent discovery, profile identity,
//! external login guidance, and validated launch selection (Issue #21).

use machina_acp_runtime::{Account, Adapter, Failure, Findings, Handshake, Help, Tools, Version};
use machina_daemon::agent_catalog::{
    AdapterAuthState, AgentCatalog, CatalogProbe, HostAgentCatalog, LaunchSelection,
    ModelCatalogReport, ProbeObservation, ProbeRequest, ProfileKind, ProfileOwnerDigest,
    ProfileSpec, RuntimeProbe, SavedProfileOwner, SessionAuthority, sanitize_profile_label,
};
use machina_domain::session as domain;
use machina_ipc_protocol::{
    AccountState, AttemptId, Availability, Capabilities, CatalogQuery, DistroId, ExecutionHost,
    ModelId, ModelOption, ModelSelection, ProfileId, ProtocolVersion, ProviderId, SessionError,
    WorktreeId,
};
use std::{
    fmt,
    num::NonZeroU32,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tokio::sync::{Notify, oneshot};

#[derive(Debug)]
struct TestErr(String);

impl fmt::Display for TestErr {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for TestErr {}

impl From<SessionError> for TestErr {
    fn from(value: SessionError) -> Self {
        Self(format!("session error: {value:?}"))
    }
}

impl From<&str> for TestErr {
    fn from(value: &str) -> Self {
        Self(value.to_owned())
    }
}

impl From<tokio::task::JoinError> for TestErr {
    fn from(value: tokio::task::JoinError) -> Self {
        Self(format!("join error: {value}"))
    }
}

type TestResult<T = ()> = Result<T, TestErr>;

fn distro(value: &str) -> TestResult<DistroId> {
    Ok(DistroId(
        domain::DistroId::new(value).map_err(|_| "invalid distro")?,
    ))
}

fn worktree(value: &str) -> TestResult<WorktreeId> {
    Ok(WorktreeId(
        domain::WorktreeId::new(value).map_err(|_| "invalid worktree")?,
    ))
}

fn provider(value: &str) -> TestResult<ProviderId> {
    Ok(ProviderId(
        domain::ProviderId::new(value).map_err(|_| "invalid provider")?,
    ))
}

fn attempt(value: &str) -> TestResult<AttemptId> {
    Ok(AttemptId(
        domain::AttemptId::new(value).map_err(|_| "invalid attempt")?,
    ))
}

fn model_id(value: &str) -> TestResult<ModelId> {
    Ok(ModelId(
        domain::ModelId::new(value).map_err(|_| "invalid model")?,
    ))
}

fn query(host: ExecutionHost, worktree_id: WorktreeId, attempt_id: AttemptId) -> CatalogQuery {
    CatalogQuery {
        protocol_version: ProtocolVersion,
        host,
        worktree_id,
        attempt_id,
    }
}

fn full_policy() -> Capabilities {
    Capabilities {
        resume: true,
        queue: true,
        steer: true,
        permissions: true,
        input: true,
        attachments: true,
        mcp: true,
        model_selection: true,
        effort: true,
        plans: true,
        context: true,
        child_work: true,
    }
}

fn model_opt(id: &str, efforts: &[&str]) -> Result<ModelOption, Failure> {
    Ok(ModelOption {
        model_id: ModelId(domain::ModelId::new(id).map_err(|_| Failure::Malformed)?),
        efforts: efforts.iter().map(|e| (*e).to_owned()).collect(),
    })
}

fn ready_observation(
    peer_name: &'static str,
    account: Account,
    adapter_auth: AdapterAuthState,
    models: Vec<ModelOption>,
) -> ProbeObservation {
    let caps = full_policy();
    ProbeObservation {
        findings: Findings {
            installation: Ok(Version {
                release: [0, 180, 0],
                build: None,
            }),
            account: Ok(account),
            adapter: Adapter::External {
                executable: peer_name,
            },
            handshake: Ok(Handshake {
                reported_name: Some(peer_name),
                version: Some(Version {
                    release: [1, 0, 0],
                    build: None,
                }),
                load_session: true,
                auth_methods: 1,
                denied_permissions: 1,
            }),
        },
        adapter_auth,
        supported: caps,
        catalog: Ok(ModelCatalogReport {
            capabilities: caps,
            models,
        }),
    }
}

fn opencode_observation(catalog: Result<ModelCatalogReport, Failure>) -> ProbeObservation {
    ProbeObservation {
        findings: Findings {
            installation: Ok(Version {
                release: [2, 4, 1],
                build: None,
            }),
            account: Err(Failure::Unsupported),
            adapter: Adapter::BuiltIn {
                args: &["acp"],
                help: Help {
                    args: &["acp", "--help"],
                    marker: "acp",
                },
            },
            handshake: Ok(Handshake {
                reported_name: Some("opencode"),
                version: Some(Version {
                    release: [2, 4, 1],
                    build: None,
                }),
                load_session: true,
                auth_methods: 0,
                denied_permissions: 1,
            }),
        },
        adapter_auth: AdapterAuthState::Unverified,
        supported: full_policy(),
        catalog,
    }
}

struct FourIds {
    opencode: ProfileId,
    claude: ProfileId,
    codex: ProfileId,
    agy: ProfileId,
}

fn register_default_four<P: CatalogProbe>(
    catalog: &HostAgentCatalog<P>,
    host: &ExecutionHost,
) -> TestResult<FourIds> {
    let opencode = catalog.register_profile(
        ProfileSpec::new(
            host.clone(),
            provider("opencode")?,
            ProfileKind::ProviderChoice,
            "oc-default",
        )?
        .with_label("OpenRouter")
        .with_default(true)
        .with_policy(full_policy()),
    )?;
    let claude = catalog.register_profile(
        ProfileSpec::new(
            host.clone(),
            provider("claude")?,
            ProfileKind::NamedProfile,
            "claude-work",
        )?
        .with_label("Work")
        .with_policy(full_policy()),
    )?;
    let codex = catalog.register_profile(
        ProfileSpec::new(
            host.clone(),
            provider("codex")?,
            ProfileKind::AccountHome,
            "codex-home",
        )?
        .with_label("Personal")
        .with_policy(full_policy()),
    )?;
    let agy = catalog.register_profile(
        ProfileSpec::new(
            host.clone(),
            provider("agy")?,
            ProfileKind::SharedHostLogin,
            "agy-shared",
        )?
        .with_label("Shared host")
        .with_default(true)
        .with_policy(full_policy()),
    )?;
    Ok(FourIds {
        opencode,
        claude,
        codex,
        agy,
    })
}

#[derive(Default)]
struct GatedProbe {
    win_started: Arc<Notify>,
    win_gate: Arc<Mutex<Option<oneshot::Receiver<ProbeObservation>>>>,
}

impl CatalogProbe for GatedProbe {
    async fn probe(&self, request: ProbeRequest) -> Result<ProbeObservation, Failure> {
        match request.host {
            ExecutionHost::Windows {} => {
                let rx = self
                    .win_gate
                    .lock()
                    .map_err(|_| Failure::Unavailable)?
                    .take();
                self.win_started.notify_one();
                match rx {
                    Some(rx) => rx.await.map_err(|_| Failure::Cancelled),
                    None => Err(Failure::Unavailable),
                }
            }
            ExecutionHost::Wsl { .. } => Ok(ready_observation(
                "codex-acp",
                Account::SignedOut,
                AdapterAuthState::Unverified,
                vec![model_opt("codex-wsl", &["low"])?],
            )),
            ExecutionHost::MacOS {} | ExecutionHost::Linux {} => Err(Failure::Unsupported),
        }
    }
}

struct ScriptedProbe {
    handler: Arc<dyn Fn(ProbeRequest) -> Result<ProbeObservation, Failure> + Send + Sync>,
}

impl CatalogProbe for ScriptedProbe {
    async fn probe(&self, request: ProbeRequest) -> Result<ProbeObservation, Failure> {
        (self.handler)(request)
    }
}

struct TimeoutProbe {
    slow_provider: &'static str,
}

impl CatalogProbe for TimeoutProbe {
    async fn probe(&self, request: ProbeRequest) -> Result<ProbeObservation, Failure> {
        let name = request.provider_id.0.as_str();
        if name == self.slow_provider {
            tokio::time::sleep(Duration::from_secs(60)).await;
            return Err(Failure::Timeout);
        }
        match name {
            "claude" => Ok(ProbeObservation {
                findings: Findings {
                    installation: Err(Failure::MissingExecutable),
                    account: Err(Failure::MissingExecutable),
                    adapter: Adapter::External {
                        executable: "claude-agent-acp",
                    },
                    handshake: Err(Failure::MissingAdapter),
                },
                adapter_auth: AdapterAuthState::Unverified,
                supported: Capabilities::default(),
                catalog: Err(Failure::MissingAdapter),
            }),
            "opencode" => Ok(opencode_observation(Err(Failure::Unavailable))),
            "agy" => Ok(ready_observation(
                "agy",
                Account::SignedIn,
                AdapterAuthState::Verified,
                vec![model_opt("agy-default", &["standard", "high"])?],
            )),
            _ => Err(Failure::Unsupported),
        }
    }
}

#[tokio::test(flavor = "current_thread")]
async fn ac1_delayed_windows_probe_never_leaks_into_wsl_catalog_or_selection() -> TestResult {
    let (win_tx, win_rx) = oneshot::channel();
    let probe = GatedProbe {
        win_started: Arc::new(Notify::new()),
        win_gate: Arc::new(Mutex::new(Some(win_rx))),
    };
    let win_started = Arc::clone(&probe.win_started);
    let catalog = Arc::new(HostAgentCatalog::new(probe, Duration::from_secs(5)));
    let codex = provider("codex")?;
    let wt = worktree("Oak/a")?;
    let win_host = ExecutionHost::Windows {};
    let wsl_host = ExecutionHost::Wsl {
        distro: distro("Ubuntu")?,
    };
    let win_profile = catalog.register_profile(
        ProfileSpec::new(
            win_host.clone(),
            codex.clone(),
            ProfileKind::AccountHome,
            "home-win-work",
        )?
        .with_label("Work")
        .with_default(true)
        .with_policy(full_policy()),
    )?;
    let wsl_profile = catalog.register_profile(
        ProfileSpec::new(
            wsl_host.clone(),
            codex.clone(),
            ProfileKind::AccountHome,
            "home-wsl-work",
        )?
        .with_label("Work")
        .with_default(true)
        .with_policy(full_policy()),
    )?;

    let win_query = query(win_host.clone(), wt.clone(), attempt("win-1")?);
    let wsl_query = query(wsl_host, wt, attempt("wsl-1")?);
    let win_catalog = Arc::clone(&catalog);
    let win_query_task = win_query.clone();
    let win_handle = tokio::spawn(async move { win_catalog.discover(win_query_task).await });
    win_started.notified().await;

    let wsl_reply = catalog.discover(wsl_query.clone()).await?;
    assert_eq!(wsl_reply.query, wsl_query);
    assert_eq!(wsl_reply.entries.len(), 1);
    assert_eq!(wsl_reply.entries[0].profile_id, wsl_profile);
    assert_eq!(wsl_reply.entries[0].account, AccountState::SignedOut);
    assert!(wsl_reply.entries[0].models.is_empty());

    catalog.disconnect_host(&win_host);
    let _sent = win_tx.send(ready_observation(
        "codex-acp",
        Account::SignedIn,
        AdapterAuthState::Verified,
        vec![model_opt("codex-win", &["high"]).map_err(|_| "invalid model")?],
    ));
    let win_err = win_handle.await?.err();
    assert!(matches!(
        win_err,
        Some(SessionError::Interrupted | SessionError::Stale)
    ));
    let cross_host = LaunchSelection {
        query: win_query,
        provider_id: codex,
        profile_id: win_profile,
        model: Some(ModelSelection {
            model_id: model_id("codex-win")?,
            effort: Some("high".into()),
        }),
    };
    assert_eq!(
        catalog.validate_selection(&cross_host, SessionAuthority::NewSession),
        Err(SessionError::Stale)
    );
    Ok(())
}

#[tokio::test(flavor = "current_thread", start_paused = true)]
async fn ac2_four_providers_isolated_across_timeout_missing_and_unsupported() -> TestResult {
    let catalog = HostAgentCatalog::new(
        TimeoutProbe {
            slow_provider: "codex",
        },
        Duration::from_secs(2),
    );
    let win = ExecutionHost::Windows {};
    let ids = register_default_four(&catalog, &win)?;
    let opencode = provider("opencode")?;
    let claude = provider("claude")?;
    let codex = provider("codex")?;
    let agy = provider("agy")?;

    let q = query(win, worktree("Oak/a")?, attempt("p-1")?);
    let reply = catalog.discover(q.clone()).await?;
    assert_eq!(reply.entries.len(), 4);
    let find = |id: &ProviderId| reply.entries.iter().find(|e| &e.provider_id == id);

    let cx = find(&codex).ok_or("missing codex")?;
    assert_eq!(cx.profile_id, ids.codex);
    assert_eq!(cx.installation, Availability::Unavailable);
    assert_eq!(cx.adapter, Availability::Unavailable);
    assert_eq!(cx.account, AccountState::Unknown);
    assert!(cx.models.is_empty());

    let cl = find(&claude).ok_or("missing claude")?;
    assert_eq!(cl.profile_id, ids.claude);
    assert_eq!(cl.installation, Availability::Missing);
    assert_eq!(cl.adapter, Availability::Missing);
    assert_eq!(cl.account, AccountState::Unknown);

    let oc = find(&opencode).ok_or("missing opencode")?;
    assert_eq!(oc.profile_id, ids.opencode);
    assert_eq!(oc.installation, Availability::Ready);
    assert_eq!(oc.account, AccountState::Unsupported);
    assert!(oc.capabilities.model_selection);
    assert!(oc.models.is_empty());

    let healthy = find(&agy).ok_or("missing agy")?;
    assert_eq!(healthy.account, AccountState::SignedIn);
    assert_eq!(healthy.adapter_account, AccountState::SignedIn);
    let launched = catalog.validate_selection(
        &LaunchSelection {
            query: q,
            provider_id: agy,
            profile_id: ids.agy,
            model: Some(ModelSelection {
                model_id: model_id("agy-default")?,
                effort: Some("high".into()),
            }),
        },
        SessionAuthority::NewSession,
    )?;
    assert!(launched.account_verified);
    assert!(launched.adapter_verified);
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
async fn ac2_unknown_account_and_rejected_adapter_auth_block_launch() -> TestResult {
    let catalog = HostAgentCatalog::new(
        ScriptedProbe {
            handler: Arc::new(|_req| {
                Ok(ProbeObservation {
                    findings: Findings {
                        installation: Ok(Version {
                            release: [2, 1, 357],
                            build: None,
                        }),
                        account: Ok(Account::Unknown),
                        adapter: Adapter::External {
                            executable: "claude-agent-acp",
                        },
                        handshake: Err(Failure::AuthenticationRequired),
                    },
                    adapter_auth: AdapterAuthState::Rejected,
                    supported: full_policy(),
                    catalog: Ok(ModelCatalogReport {
                        capabilities: full_policy(),
                        models: Vec::new(),
                    }),
                })
            }),
        },
        Duration::from_secs(2),
    );
    let win = ExecutionHost::Windows {};
    let claude = provider("claude")?;
    let cl_id = catalog.register_profile(
        ProfileSpec::new(
            win.clone(),
            claude.clone(),
            ProfileKind::NamedProfile,
            "claude-auth",
        )?
        .with_label("Work")
        .with_policy(full_policy()),
    )?;
    let q = query(win, worktree("Oak/a")?, attempt("p-2")?);
    let reply = catalog.discover(q.clone()).await?;
    assert_eq!(reply.entries[0].account, AccountState::Unknown);
    assert_eq!(reply.entries[0].adapter, Availability::Unverified);
    assert_eq!(reply.entries[0].adapter_account, AccountState::SignedOut);
    assert_eq!(
        catalog.validate_selection(
            &LaunchSelection {
                query: q,
                provider_id: claude,
                profile_id: cl_id,
                model: None,
            },
            SessionAuthority::NewSession,
        ),
        Err(SessionError::Unavailable)
    );
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
async fn ac3_login_guidance_sanitizes_aliases_and_redacts_debug_secrets() -> TestResult {
    let catalog = HostAgentCatalog::new(
        ScriptedProbe {
            handler: Arc::new(|_| Err(Failure::Unsupported)),
        },
        Duration::from_secs(5),
    );
    let host = ExecutionHost::Windows {};
    let wt = worktree("Oak/a")?;
    let codex = provider("codex")?;
    let opencode = provider("opencode")?;
    let claude = provider("claude")?;
    let agy = provider("agy")?;

    let sentinel = ProfileSpec::new(
        host.clone(),
        codex.clone(),
        ProfileKind::AccountHome,
        "SENTINEL_HOME_PATH",
    )?
    .with_label("private@example.invalid")
    .with_default(true);
    assert!(!format!("{sentinel:?}").contains("SENTINEL_HOME_PATH"));
    let codex_id = catalog.register_profile(sentinel)?;
    let oc_id = catalog.register_profile(
        ProfileSpec::new(
            host.clone(),
            opencode.clone(),
            ProfileKind::ProviderChoice,
            "oc-1",
        )?
        .with_label("sk-1234567890abcdefghijklmnop"),
    )?;
    let cl_id = catalog.register_profile(
        ProfileSpec::new(
            host.clone(),
            claude.clone(),
            ProfileKind::NamedProfile,
            "cl-1",
        )?
        .with_label("C:\\Users\\alice\\.claude"),
    )?;
    let agy_id = catalog.register_profile(
        ProfileSpec::new(
            host.clone(),
            agy.clone(),
            ProfileKind::SharedHostLogin,
            "agy-1",
        )?
        .with_label("https://evil.example/oauth")
        .with_default(true),
    )?;
    assert_eq!(
        sanitize_profile_label(
            "Bearer abcdefghijklmnopqrstuvwx1234",
            ProfileId(NonZeroU32::MIN),
            false,
        ),
        "Profile 1"
    );

    let win = Duration::from_secs(30);
    let h_oc = catalog.begin_login(&host, &wt, &attempt("l-oc")?, &opencode, oc_id, win)?;
    let h_cl = catalog.begin_login(&host, &wt, &attempt("l-cl")?, &claude, cl_id, win)?;
    let h_cx = catalog.begin_login(&host, &wt, &attempt("l-cx")?, &codex, codex_id, win)?;
    let h_ag = catalog.begin_login(&host, &wt, &attempt("l-ag")?, &agy, agy_id, win)?;
    assert_eq!(h_oc.guidance.command, "opencode auth login");
    assert_eq!(h_cl.guidance.command, "claude auth login");
    assert_eq!(h_cx.guidance.command, "codex login");
    assert_eq!(h_ag.guidance.command, "agy login");
    assert_eq!(h_cx.guidance.profile_label, "Default");
    assert_eq!(h_cl.guidance.profile_label, format!("Profile {}", cl_id.0));
    assert_eq!(h_ag.guidance.profile_label, "Default");
    Ok(())
}

fn login_recheck_catalog(signed_in: Arc<AtomicBool>) -> HostAgentCatalog<ScriptedProbe> {
    HostAgentCatalog::new(
        ScriptedProbe {
            handler: Arc::new(move |req| match req.provider_id.0.as_str() {
                "opencode" => Ok(opencode_observation(Ok(ModelCatalogReport {
                    capabilities: full_policy(),
                    models: vec![model_opt("oc-model", &[])?],
                }))),
                "codex" => Ok(ready_observation(
                    "codex-acp",
                    if signed_in.load(Ordering::SeqCst) {
                        Account::SignedIn
                    } else {
                        Account::SignedOut
                    },
                    AdapterAuthState::Unverified,
                    vec![model_opt("codex-main", &["low"])?],
                )),
                _ => Err(Failure::Unsupported),
            }),
        },
        Duration::from_secs(5),
    )
}

#[tokio::test(flavor = "current_thread", start_paused = true)]
async fn ac3_login_cancel_and_timeout_enforce_handoff_state() -> TestResult {
    let catalog = login_recheck_catalog(Arc::new(AtomicBool::new(false)));
    let host = ExecutionHost::Windows {};
    let wt = worktree("Oak/a")?;
    let codex = provider("codex")?;
    let ids = register_default_four(&catalog, &host)?;
    let window = Duration::from_secs(30);

    let h1 = catalog.begin_login(&host, &wt, &attempt("l-1")?, &codex, ids.codex, window)?;
    let h2 = catalog.begin_login(&host, &wt, &attempt("l-2")?, &codex, ids.codex, window)?;
    assert!(!h1.is_pending());
    catalog.cancel_login(&h1)?;
    assert!(h2.is_pending());

    tokio::time::advance(Duration::from_secs(31)).await;
    assert_eq!(
        catalog.recheck_login(&h2, attempt("l-2-r")?).await.err(),
        Some(SessionError::Timeout)
    );

    let h3 = catalog.begin_login(&host, &wt, &attempt("l-3")?, &codex, ids.codex, window)?;
    catalog.cancel_login(&h3)?;
    assert_eq!(
        catalog.recheck_login(&h3, attempt("l-3-r")?).await.err(),
        Some(SessionError::Stale)
    );
    Ok(())
}

#[tokio::test(flavor = "current_thread", start_paused = true)]
async fn ac3_login_retry_and_recheck_preserve_unverified_status() -> TestResult {
    let signed_in = Arc::new(AtomicBool::new(false));
    let catalog = login_recheck_catalog(Arc::clone(&signed_in));
    let host = ExecutionHost::Windows {};
    let wt = worktree("Oak/a")?;
    let codex = provider("codex")?;
    let opencode = provider("opencode")?;
    let ids = register_default_four(&catalog, &host)?;
    let window = Duration::from_secs(30);

    let h_cx = catalog.begin_login(&host, &wt, &attempt("l-4")?, &codex, ids.codex, window)?;
    let mid = catalog
        .discover(query(host.clone(), wt.clone(), attempt("mid")?))
        .await?;
    let mid_cx = mid
        .entries
        .iter()
        .find(|e| e.provider_id == codex)
        .ok_or("missing codex")?;
    assert_eq!(mid_cx.account, AccountState::Pending);

    signed_in.store(true, Ordering::SeqCst);
    let after = catalog.recheck_login(&h_cx, attempt("after")?).await?;
    let after_cx = after
        .entries
        .iter()
        .find(|e| e.provider_id == codex)
        .ok_or("missing codex")?;
    assert_eq!(after_cx.account, AccountState::SignedIn);
    assert_eq!(after_cx.adapter_account, AccountState::Unknown);

    let h_oc = catalog.begin_login(
        &host,
        &wt,
        &attempt("l-oc")?,
        &opencode,
        ids.opencode,
        window,
    )?;
    let oc_after = catalog.recheck_login(&h_oc, attempt("oc-r")?).await?;
    let oc_launch = catalog.validate_selection(
        &LaunchSelection {
            query: oc_after.query,
            provider_id: opencode,
            profile_id: ids.opencode,
            model: Some(ModelSelection {
                model_id: model_id("oc-model")?,
                effort: None,
            }),
        },
        SessionAuthority::NewSession,
    )?;
    assert!(!oc_launch.account_verified);
    assert!(!oc_launch.adapter_verified);
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
async fn ac4_profile_kinds_shared_login_and_non_reused_handles() -> TestResult {
    let catalog = HostAgentCatalog::new(
        ScriptedProbe {
            handler: Arc::new(|_| Err(Failure::Unsupported)),
        },
        Duration::from_secs(5),
    );
    let win = ExecutionHost::Windows {};
    let ubuntu = ExecutionHost::Wsl {
        distro: distro("Ubuntu")?,
    };
    let debian = ExecutionHost::Wsl {
        distro: distro("Debian")?,
    };
    let agy = provider("agy")?;
    let claude = provider("claude")?;

    assert_eq!(
        catalog.register_profile(ProfileSpec::new(
            win.clone(),
            claude.clone(),
            ProfileKind::SharedHostLogin,
            "bad-kind",
        )?),
        Err(SessionError::Invalid)
    );
    let agy_win = catalog.register_profile(ProfileSpec::new(
        win.clone(),
        agy.clone(),
        ProfileKind::SharedHostLogin,
        "agy-win",
    )?)?;
    assert_eq!(
        catalog.register_profile(ProfileSpec::new(
            win.clone(),
            agy.clone(),
            ProfileKind::SharedHostLogin,
            "agy-win-2",
        )?),
        Err(SessionError::Conflict)
    );
    let agy_ubuntu = catalog.register_profile(ProfileSpec::new(
        ubuntu,
        agy.clone(),
        ProfileKind::SharedHostLogin,
        "agy-ubuntu",
    )?)?;
    let agy_debian = catalog.register_profile(ProfileSpec::new(
        debian,
        agy,
        ProfileKind::SharedHostLogin,
        "agy-debian",
    )?)?;
    assert_ne!(agy_win, agy_ubuntu);
    assert_ne!(agy_ubuntu, agy_debian);

    let first = catalog.register_profile(ProfileSpec::new(
        win.clone(),
        claude.clone(),
        ProfileKind::NamedProfile,
        "claude-a",
    )?)?;
    assert!(catalog.remove_profile(&win, &claude, first)?);
    let second = catalog.register_profile(ProfileSpec::new(
        win.clone(),
        claude.clone(),
        ProfileKind::NamedProfile,
        "claude-b",
    )?)?;
    let same = catalog.register_profile(ProfileSpec::new(
        win,
        claude,
        ProfileKind::NamedProfile,
        "claude-b",
    )?)?;
    assert_ne!(first, second);
    assert_eq!(second, same);
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
async fn ac4_profile_change_applies_only_to_new_sessions_and_rejects_cross_host() -> TestResult {
    let catalog = HostAgentCatalog::new(
        ScriptedProbe {
            handler: Arc::new(|_| {
                Ok(ready_observation(
                    "claude-agent-acp",
                    Account::SignedIn,
                    AdapterAuthState::Verified,
                    vec![model_opt("m1", &["low"])?],
                ))
            }),
        },
        Duration::from_secs(5),
    );
    let win = ExecutionHost::Windows {};
    let ubuntu = ExecutionHost::Wsl {
        distro: distro("Ubuntu")?,
    };
    let claude = provider("claude")?;
    let first = catalog.register_profile(
        ProfileSpec::new(
            win.clone(),
            claude.clone(),
            ProfileKind::NamedProfile,
            "claude-a",
        )?
        .with_policy(full_policy()),
    )?;
    let second = catalog.register_profile(
        ProfileSpec::new(
            win.clone(),
            claude.clone(),
            ProfileKind::NamedProfile,
            "claude-b",
        )?
        .with_policy(full_policy()),
    )?;
    let wt = worktree("Oak/a")?;
    let reply = catalog
        .discover(query(win.clone(), wt.clone(), attempt("s-1")?))
        .await?;
    let existing = domain::Conversation {
        host: (&win).into(),
        worktree: wt.0.clone(),
        provider: claude.0.clone(),
        profile: domain::ProfileId(first.0),
        session: domain::SessionId::new("main").map_err(|_| "invalid session")?,
    };
    let changed = LaunchSelection {
        query: reply.query,
        provider_id: claude.clone(),
        profile_id: second,
        model: Some(ModelSelection {
            model_id: model_id("m1")?,
            effort: None,
        }),
    };
    assert_eq!(
        catalog.validate_selection(
            &changed,
            SessionAuthority::RecoveredSession {
                conversation: &existing,
                expected_owner: catalog.owner_digest(&win, &claude, first)?,
            },
        ),
        Err(SessionError::Conflict)
    );
    assert!(
        catalog
            .validate_selection(&changed, SessionAuthority::NewSession)
            .is_ok()
    );

    let cross = LaunchSelection {
        query: query(ubuntu, wt, attempt("s-1")?),
        provider_id: claude,
        profile_id: second,
        model: Some(ModelSelection {
            model_id: model_id("m1")?,
            effort: None,
        }),
    };
    assert_eq!(
        catalog.validate_selection(&cross, SessionAuthority::NewSession),
        Err(SessionError::Stale)
    );
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
async fn ac5_capability_intersection_and_no_silent_model_or_effort_substitution() -> TestResult {
    let narrow_policy = Capabilities {
        model_selection: true,
        effort: false,
        ..Capabilities::default()
    };
    let catalog = HostAgentCatalog::new(
        ScriptedProbe {
            handler: Arc::new(|_req| {
                Ok(ready_observation(
                    "codex-acp",
                    Account::SignedIn,
                    AdapterAuthState::Verified,
                    vec![
                        model_opt("m1", &["low", "high"])?,
                        model_opt("m1", &["duplicate"])?,
                    ],
                ))
            }),
        },
        Duration::from_secs(5),
    );
    let win = ExecutionHost::Windows {};
    let codex = provider("codex")?;
    let cx_id = catalog.register_profile(
        ProfileSpec::new(
            win.clone(),
            codex.clone(),
            ProfileKind::AccountHome,
            "codex-home",
        )?
        .with_policy(narrow_policy),
    )?;
    let reply = catalog
        .discover(query(win, worktree("Oak/a")?, attempt("cap-1")?))
        .await?;
    assert_eq!(reply.entries[0].models.len(), 1);
    assert!(reply.entries[0].models[0].efforts.is_empty());
    assert!(!reply.entries[0].capabilities.effort);

    let check = |model: Option<ModelSelection>| {
        catalog.validate_selection(
            &LaunchSelection {
                query: reply.query.clone(),
                provider_id: codex.clone(),
                profile_id: cx_id,
                model,
            },
            SessionAuthority::NewSession,
        )
    };
    assert_eq!(
        check(Some(ModelSelection {
            model_id: model_id("removed-model")?,
            effort: None,
        })),
        Err(SessionError::Unsupported)
    );
    assert_eq!(
        check(Some(ModelSelection {
            model_id: model_id("m1")?,
            effort: Some("high".into()),
        })),
        Err(SessionError::Unsupported)
    );
    assert_eq!(check(None), Err(SessionError::Invalid));
    assert!(
        check(Some(ModelSelection {
            model_id: model_id("m1")?,
            effort: None,
        }))
        .is_ok()
    );
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
async fn runtime_probe_rejects_foreign_host_without_spawning() -> TestResult {
    let foreign = if cfg!(windows) {
        ExecutionHost::Linux {}
    } else {
        ExecutionHost::Windows {}
    };
    let res = RuntimeProbe
        .probe(ProbeRequest {
            host: foreign,
            worktree_id: worktree("Oak/a")?,
            provider_id: provider("codex")?,
            profile_id: ProfileId(NonZeroU32::MIN),
            kind: ProfileKind::AccountHome,
            tools: Tools::default(),
            budget: Duration::from_secs(1),
        })
        .await;
    assert!(matches!(res, Err(Failure::WrongHost)));
    Ok(())
}

fn profile_by_tool_probe() -> ScriptedProbe {
    ScriptedProbe {
        handler: Arc::new(|req| {
            let cli_tag = req.tools.cli.to_string_lossy();
            let model_name = match cli_tag.as_ref() {
                "probe-a" => "model-a",
                "probe-b" => "model-b",
                _ => return Err(Failure::Unsupported),
            };
            Ok(ready_observation(
                "claude-agent-acp",
                Account::SignedIn,
                AdapterAuthState::Verified,
                vec![model_opt(model_name, &["low"])?],
            ))
        }),
    }
}

fn claude_profile_spec(
    host: &ExecutionHost,
    identity: &str,
    label: &str,
    tool_tag: &str,
) -> TestResult<ProfileSpec> {
    let tools = Tools {
        cli: std::path::PathBuf::from(tool_tag),
        adapter: None,
        adapter_script: None,
    };
    Ok(ProfileSpec::new(
        host.clone(),
        provider("claude")?,
        ProfileKind::NamedProfile,
        identity,
    )?
    .with_label(label)
    .with_tools(tools)
    .with_policy(full_policy()))
}

fn select_claude(
    q: &CatalogQuery,
    profile_id: ProfileId,
    chosen_model: &str,
) -> TestResult<LaunchSelection> {
    Ok(LaunchSelection {
        query: q.clone(),
        provider_id: provider("claude")?,
        profile_id,
        model: Some(ModelSelection {
            model_id: model_id(chosen_model)?,
            effort: None,
        }),
    })
}

#[tokio::test(flavor = "current_thread")]
async fn profile_handle_never_aliases_b_when_registry_recreated_in_reverse_order() -> TestResult {
    let host = ExecutionHost::Windows {};
    let wt = worktree("Oak/a")?;
    let claude = provider("claude")?;

    // Catalog 1: register A then B.
    let c1 = HostAgentCatalog::new(profile_by_tool_probe(), Duration::from_secs(5));
    let spec_a = claude_profile_spec(&host, "SENTINEL_HOME_A", "Alpha", "probe-a")?;
    let spec_b = claude_profile_spec(&host, "SENTINEL_HOME_B", "Beta", "probe-b")?;
    assert!(!format!("{spec_a:?}").contains("SENTINEL_HOME_A"));
    assert!(!format!("{spec_b:?}").contains("SENTINEL_HOME_B"));
    let id_a = c1.register_profile(spec_a)?;
    let owner_a = c1.owner_digest(&host, &claude, id_a)?;
    let id_b = c1.register_profile(spec_b)?;
    assert_ne!(id_a, id_b);

    let q1 = query(host.clone(), wt.clone(), attempt("r-1")?);
    let r1 = c1.discover(q1).await?;
    let r1_json = serde_json::to_string(&r1).map_err(|_| "serialize reply failed")?;
    assert!(!r1_json.contains("SENTINEL_HOME_A"));
    assert!(!r1_json.contains("SENTINEL_HOME_B"));
    let existing_a = domain::Conversation {
        host: (&host).into(),
        worktree: wt.0.clone(),
        provider: claude.0.clone(),
        profile: domain::ProfileId(id_a.0),
        session: domain::SessionId::new("main").map_err(|_| "invalid session")?,
    };
    let recovered_a = || SessionAuthority::RecoveredSession {
        conversation: &existing_a,
        expected_owner: owner_a,
    };

    // Catalog 2: recreate fresh and register B then A (reverse order).
    let c2 = HostAgentCatalog::new(profile_by_tool_probe(), Duration::from_secs(5));
    let id_b_2 = c2.register_profile(claude_profile_spec(
        &host,
        "SENTINEL_HOME_B",
        "Beta",
        "probe-b",
    )?)?;
    let id_a_2 = c2.register_profile(claude_profile_spec(
        &host,
        "SENTINEL_HOME_A",
        "Alpha",
        "probe-a",
    )?)?;
    assert_eq!(id_a_2, id_a, "prior A handle must stay bound to A");
    assert_eq!(id_b_2, id_b, "prior B handle must stay bound to B");

    let q2 = query(host, wt, attempt("r-2")?);
    let _r2 = c2.discover(q2.clone()).await?;
    let a_on_a = select_claude(&q2, id_a, "model-a")?;
    let launch_new = c2.validate_selection(&a_on_a, SessionAuthority::NewSession)?;
    assert!(!format!("{launch_new:?}").contains("SENTINEL_HOME_A"));
    let _launch_existing = c2.validate_selection(&a_on_a, recovered_a())?;
    let a_on_b_model = select_claude(&q2, id_a, "model-b")?;
    assert_eq!(
        c2.validate_selection(&a_on_b_model, SessionAuthority::NewSession),
        Err(SessionError::Unsupported)
    );
    assert_eq!(
        c2.validate_selection(&a_on_b_model, recovered_a()),
        Err(SessionError::Unsupported)
    );
    assert_eq!(
        c2.validate_selection(&select_claude(&q2, id_b_2, "model-b")?, recovered_a()),
        Err(SessionError::Conflict)
    );
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
async fn profile_handle_never_aliases_b_when_registry_recreated_with_only_b() -> TestResult {
    let host = ExecutionHost::Windows {};
    let wt = worktree("Oak/a")?;
    let claude = provider("claude")?;

    // Catalog 1: register A then B.
    let c1 = HostAgentCatalog::new(profile_by_tool_probe(), Duration::from_secs(5));
    let id_a = c1.register_profile(claude_profile_spec(
        &host,
        "SENTINEL_HOME_A",
        "Alpha",
        "probe-a",
    )?)?;
    let owner_a = c1.owner_digest(&host, &claude, id_a)?;
    let id_b = c1.register_profile(claude_profile_spec(
        &host,
        "SENTINEL_HOME_B",
        "Beta",
        "probe-b",
    )?)?;
    let existing_a = domain::Conversation {
        host: (&host).into(),
        worktree: wt.0.clone(),
        provider: claude.0.clone(),
        profile: domain::ProfileId(id_a.0),
        session: domain::SessionId::new("main").map_err(|_| "invalid session")?,
    };
    let recovered_a = || SessionAuthority::RecoveredSession {
        conversation: &existing_a,
        expected_owner: owner_a,
    };

    // Catalog 3: recreate fresh and register only B.
    let c3 = HostAgentCatalog::new(profile_by_tool_probe(), Duration::from_secs(5));
    let id_b_3 = c3.register_profile(claude_profile_spec(
        &host,
        "SENTINEL_HOME_B",
        "Beta",
        "probe-b",
    )?)?;
    assert_eq!(id_b_3, id_b, "B must keep its own handle without taking A");
    assert_ne!(id_b_3, id_a, "prior A handle must never collide with B");

    let q3 = query(host, wt, attempt("r-3")?);
    let _r3 = c3.discover(q3.clone()).await?;
    let stale_a_with_b_model = select_claude(&q3, id_a, "model-b")?;
    assert_eq!(
        c3.validate_selection(&stale_a_with_b_model, SessionAuthority::NewSession),
        Err(SessionError::Stale)
    );
    assert_eq!(
        c3.validate_selection(&stale_a_with_b_model, recovered_a()),
        Err(SessionError::Stale)
    );
    let stale_a_with_a_model = select_claude(&q3, id_a, "model-a")?;
    assert_eq!(
        c3.validate_selection(&stale_a_with_a_model, SessionAuthority::NewSession),
        Err(SessionError::Stale)
    );
    assert_eq!(
        c3.validate_selection(&stale_a_with_a_model, recovered_a()),
        Err(SessionError::Stale)
    );
    let b_selection = select_claude(&q3, id_b_3, "model-b")?;
    assert_eq!(
        c3.validate_selection(&b_selection, recovered_a()),
        Err(SessionError::Conflict)
    );
    let _b_new_launch = c3.validate_selection(&b_selection, SessionAuthority::NewSession)?;
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
async fn recovered_handle_rejects_conflicting_saved_owner_in_fresh_registry() -> TestResult {
    let host = ExecutionHost::Windows {};
    let wt = worktree("Oak/a")?;
    let claude = provider("claude")?;
    let seed = HostAgentCatalog::new(profile_by_tool_probe(), Duration::from_secs(5));
    let id_b = seed.register_profile(claude_profile_spec(
        &host,
        "SENTINEL_HOME_B",
        "Beta",
        "probe-b",
    )?)?;
    let actual_owner_b = seed.owner_digest(&host, &claude, id_b)?;
    let conflicting_owner = ProfileOwnerDigest::from_bytes([0xAB; 32]);
    let saved_conflict = SavedProfileOwner {
        host: host.clone(),
        provider_id: claude.clone(),
        profile_id: id_b,
        owner_digest: conflicting_owner,
    };

    // Hydrated fresh registry rejects conflicting profile registration either order.
    let hydrated = HostAgentCatalog::new(profile_by_tool_probe(), Duration::from_secs(5));
    hydrated.restore_saved_owner(saved_conflict.clone())?;
    assert_eq!(
        hydrated.register_profile(claude_profile_spec(
            &host,
            "SENTINEL_HOME_B",
            "Beta",
            "probe-b",
        )?),
        Err(SessionError::Conflict)
    );

    // Unhydrated fresh registry rejects launch under conflicting recovered owner digest,
    // while explicit new-session reselection succeeds cleanly.
    let unhydrated = HostAgentCatalog::new(profile_by_tool_probe(), Duration::from_secs(5));
    let live_b = unhydrated.register_profile(claude_profile_spec(
        &host,
        "SENTINEL_HOME_B",
        "Beta",
        "probe-b",
    )?)?;
    assert_eq!(
        unhydrated.restore_saved_owner(saved_conflict),
        Err(SessionError::Conflict)
    );
    let q = query(host.clone(), wt.clone(), attempt("owner-check")?);
    let _reply = unhydrated.discover(q.clone()).await?;
    let recovered_at_b = domain::Conversation {
        host: (&host).into(),
        worktree: wt.0,
        provider: claude.0.clone(),
        profile: domain::ProfileId(live_b.0),
        session: domain::SessionId::new("main").map_err(|_| "invalid session")?,
    };
    let b_sel = select_claude(&q, live_b, "model-b")?;
    assert_eq!(
        unhydrated.validate_selection(
            &b_sel,
            SessionAuthority::RecoveredSession {
                conversation: &recovered_at_b,
                expected_owner: conflicting_owner,
            },
        ),
        Err(SessionError::Conflict)
    );
    let reselected = unhydrated.validate_selection(&b_sel, SessionAuthority::NewSession)?;
    assert_eq!(reselected.owner_digest, actual_owner_b);
    unhydrated.restore_saved_owner(SavedProfileOwner {
        host,
        provider_id: claude,
        profile_id: live_b,
        owner_digest: actual_owner_b,
    })?;
    let _matched = unhydrated.validate_selection(
        &b_sel,
        SessionAuthority::RecoveredSession {
            conversation: &recovered_at_b,
            expected_owner: actual_owner_b,
        },
    )?;
    Ok(())
}

#[tokio::test]
async fn catalog_update_invalidates_completed_discovery() -> TestResult {
    let host = ExecutionHost::Windows {};
    let catalog = HostAgentCatalog::new(profile_by_tool_probe(), Duration::from_secs(5));
    let id = catalog.register_profile(claude_profile_spec(&host, "home", "Work", "probe-a")?)?;
    let q = query(host.clone(), worktree("Oak/a")?, attempt("first")?);
    let selection = select_claude(&q, id, "model-a")?;
    catalog.discover(q).await?;
    catalog.validate_selection(&selection, SessionAuthority::NewSession)?;
    assert_eq!(
        catalog.register_profile(claude_profile_spec(&host, "home", "Work", "probe-b")?)?,
        id
    );
    assert!(matches!(
        catalog.validate_selection(&selection, SessionAuthority::NewSession),
        Err(SessionError::Stale)
    ));
    Ok(())
}

#[tokio::test]
async fn catalog_update_supersedes_running_discovery() -> TestResult {
    let host = ExecutionHost::Windows {};
    let (tx, rx) = oneshot::channel();
    let started = Arc::new(Notify::new());
    let catalog = HostAgentCatalog::new(
        GatedProbe {
            win_started: started.clone(),
            win_gate: Arc::new(Mutex::new(Some(rx))),
        },
        Duration::from_secs(5),
    );
    catalog.register_profile(claude_profile_spec(&host, "home", "Work", "probe-a")?)?;
    let q = query(host.clone(), worktree("Oak/a")?, attempt("first")?);
    let update = claude_profile_spec(&host, "home", "Work", "probe-b")?;
    let (reply, result) = tokio::join!(catalog.discover(q), async {
        started.notified().await;
        let result = catalog.register_profile(update);
        drop(tx);
        result
    });
    result?;
    assert!(matches!(reply, Err(SessionError::Stale)));
    Ok(())
}

#[tokio::test]
async fn catalog_login_blocks_cached_discovery() -> TestResult {
    let host = ExecutionHost::Windows {};
    let wt = worktree("Oak/a")?;
    let catalog = HostAgentCatalog::new(profile_by_tool_probe(), Duration::from_secs(5));
    let id = catalog.register_profile(claude_profile_spec(&host, "home", "Work", "probe-a")?)?;
    let q = query(host.clone(), wt.clone(), attempt("first")?);
    let selection = select_claude(&q, id, "model-a")?;
    catalog.discover(q).await?;
    catalog.begin_login(
        &host,
        &wt,
        &attempt("login")?,
        &provider("claude")?,
        id,
        Duration::from_secs(60),
    )?;
    assert!(matches!(
        catalog.validate_selection(&selection, SessionAuthority::NewSession),
        Err(SessionError::Conflict)
    ));
    Ok(())
}

#[tokio::test]
async fn catalog_login_blocks_discovery_already_in_flight() -> TestResult {
    let host = ExecutionHost::Windows {};
    let wt = worktree("Oak/a")?;
    let (tx, rx) = oneshot::channel();
    let started = Arc::new(Notify::new());
    let catalog = HostAgentCatalog::new(
        GatedProbe {
            win_started: started.clone(),
            win_gate: Arc::new(Mutex::new(Some(rx))),
        },
        Duration::from_secs(5),
    );
    let id = catalog.register_profile(claude_profile_spec(&host, "home", "Work", "probe-a")?)?;
    let q = query(host.clone(), wt.clone(), attempt("first")?);
    let selection = select_claude(&q, id, "model-a")?;
    let (reply, login) = tokio::join!(catalog.discover(q), async {
        started.notified().await;
        let handoff = catalog.begin_login(
            &host,
            &wt,
            &attempt("login")?,
            &provider("claude")?,
            id,
            Duration::from_secs(60),
        )?;
        let observation = ready_observation(
            "claude-agent-acp",
            Account::SignedIn,
            AdapterAuthState::Verified,
            vec![model_opt("model-a", &["low"]).map_err(|_| "model")?],
        );
        tx.send(observation).map_err(|_| "probe dropped")?;
        Ok::<_, TestErr>(handoff)
    });
    let handoff = login?;
    reply?;
    assert!(matches!(
        catalog.validate_selection(&selection, SessionAuthority::NewSession),
        Err(SessionError::Conflict)
    ));
    catalog.cancel_login(&handoff)?;
    catalog.validate_selection(&selection, SessionAuthority::NewSession)?;
    Ok(())
}

#[tokio::test]
async fn catalog_removal_revokes_login_before_reregistration() -> TestResult {
    let host = ExecutionHost::Windows {};
    let wt = worktree("Oak/a")?;
    let catalog = HostAgentCatalog::new(profile_by_tool_probe(), Duration::from_secs(5));
    let spec = || claude_profile_spec(&host, "home", "Work", "probe-a");
    let id = catalog.register_profile(spec()?)?;
    let claude = provider("claude")?;
    let login = catalog.begin_login(
        &host,
        &wt,
        &attempt("login")?,
        &claude,
        id,
        Duration::from_secs(60),
    )?;
    assert!(catalog.remove_profile(&host, &claude, id)?);
    assert_eq!(catalog.register_profile(spec()?)?, id);
    let reply = catalog.discover(query(host, wt, attempt("fresh")?)).await?;
    assert_eq!(
        reply.entries.first().ok_or("missing entry")?.account,
        AccountState::SignedIn
    );
    assert!(!login.is_pending());
    Ok(())
}
