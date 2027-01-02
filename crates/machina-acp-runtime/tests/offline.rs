#[path = "support/live.rs"]
mod live;
#[path = "support/peer.rs"]
mod peer;
#[path = "support/scenarios.rs"]
mod scenarios;

use machina_acp_runtime::{
    AGY, Account, Agent, CLAUDE, CODEX, Diagnostics, Failure, Findings, Host, OPENCODE, Tools,
};
use machina_domain::session::{
    AttemptId, Conversation, DistroId, ExecutionHost, ProfileId, ProviderId, SessionId,
    SessionScope, SubmissionId, Turn, TurnId, WorktreeId,
};
use std::{env, fs, io, path::PathBuf, process::Command, time::Duration};

fn turn(label: &str) -> Result<Turn, Failure> {
    Ok(Turn {
        turn: TurnId::new(label).map_err(|_| Failure::Malformed)?,
        submission: SubmissionId::new(label).map_err(|_| Failure::Malformed)?,
    })
}

const BUDGET: Duration = Duration::from_secs(10);

struct Fixture {
    dir: tempfile::TempDir,
    path: PathBuf,
    agent: &'static Agent,
}

impl Fixture {
    fn scope(&self) -> Result<SessionScope, Failure> {
        let host = match Host::local() {
            Host::Windows => ExecutionHost::Windows,
            Host::MacOS => ExecutionHost::MacOS,
            Host::Linux => ExecutionHost::Linux,
            Host::Wsl(name) => ExecutionHost::Wsl(
                DistroId::new(name.to_string_lossy()).map_err(|_| Failure::Malformed)?,
            ),
        };
        Ok(SessionScope {
            conversation: Conversation {
                host,
                worktree: WorktreeId::new("checkout").map_err(|_| Failure::Malformed)?,
                provider: ProviderId::new(self.agent.id).map_err(|_| Failure::Malformed)?,
                profile: ProfileId(std::num::NonZeroU32::MIN),
                session: SessionId::new("local-main").map_err(|_| Failure::Malformed)?,
            },
            attempt: AttemptId::new("one").map_err(|_| Failure::Malformed)?,
        })
    }
    fn new(agent: &'static Agent, mode: &str) -> io::Result<Self> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join(format!(
            "fixture-{}-{mode}{}",
            agent.id,
            env::consts::EXE_SUFFIX
        ));
        let exe = env::current_exe()?;
        if fs::hard_link(&exe, &path).is_err() {
            fs::copy(exe, &path)?;
        }
        Ok(Self { dir, path, agent })
    }

    fn start(&self, checks: &mut Diagnostics) -> machina_acp_runtime::Attempt {
        checks.begin(
            Host::local(),
            self.agent,
            Tools {
                cli: self.path.clone(),
                adapter: Some(self.path.clone()),
                adapter_script: None,
            },
        )
    }

    async fn inspect(&self, checks: &mut Diagnostics) -> Result<Findings, Failure> {
        let report = self.start(checks).run(BUDGET).await?;
        clean(&report.findings);
        Ok(report.findings)
    }
}

fn clean(findings: &Findings) {
    let public = format!("{findings:?}");
    for secret in ["SENTINEL", "private@", "https://", "HIDDEN", "token="] {
        assert!(!public.contains(secret));
    }
}

async fn walkthrough(
    agent: &'static Agent,
    command: &str,
    version: [u16; 3],
) -> Result<(), Failure> {
    let mut checks = Diagnostics::default();
    let fixture = Fixture::new(agent, "ready")?;
    let first = fixture.start(&mut checks).run(BUDGET).await?;
    clean(&first.findings);
    assert_eq!(first.findings.installation?.release, version);
    let provider_only = agent.id == "opencode";
    if provider_only {
        assert_eq!(first.findings.account, Err(Failure::Unsupported));
    } else {
        assert_eq!(first.findings.account, Ok(Account::SignedOut));
    }
    assert_eq!(first.findings.handshake?.denied_permissions, 1);
    let login = fixture.start(&mut checks).login(BUDGET);
    assert!(!first.identity.is_current());
    assert_eq!(login.command(), Some(command));
    checks.cancel(login.identity());
    assert!(matches!(
        login.recheck(BUDGET).await,
        Err(Failure::Cancelled)
    ));
    assert!(!fixture.path.with_extension("signed-in").exists());

    let retry = fixture.start(&mut checks).login(BUDGET);
    // The simulated user, never the diagnostic, performs this external step.
    let status = Command::new(&fixture.path)
        .args(command.split_ascii_whitespace().skip(1))
        .status()?;
    assert!(status.success());
    let after = retry.recheck(BUDGET).await?;
    clean(&after.findings);
    if provider_only {
        assert_eq!(after.findings.account, Err(Failure::Unsupported));
    } else {
        assert_eq!(after.findings.account, Ok(Account::SignedIn));
    }
    let peer = after.findings.handshake?;
    assert_eq!(peer.denied_permissions, 1);
    assert_eq!(peer.auth_methods, 1);
    assert!(peer.load_session);
    assert_eq!(
        peer.version.ok_or(Failure::UnknownVersion)?.release,
        [1, 2, 3]
    );
    assert!(peer.reported_name.is_some());
    let failed = Fixture::new(agent, "broken")?.inspect(&mut checks).await?;
    assert_eq!(failed.handshake, Err(Failure::IncompatibleProtocol));
    if !provider_only {
        assert_eq!(failed.account, Ok(Account::Unknown));
    }
    assert!(!after.identity.is_current());
    println!(
        "{}: offline cancel, fake login, recheck, denial, incompatible peer passed",
        agent.id
    );
    Ok(())
}

async fn protocol() -> Result<(), Failure> {
    let mut checks = Diagnostics::default();
    for (mode, failure) in [
        ("wrong", Failure::UnmatchedResponse),
        ("mismatch", Failure::UnexpectedAdapter),
        ("string", Failure::Malformed),
        ("rpc", Failure::Malformed),
        ("mixed", Failure::Malformed),
        ("invalid", Failure::Malformed),
        ("malformed", Failure::Malformed),
        ("partial", Failure::Malformed),
        ("large", Failure::Oversized),
        ("exit", Failure::Exited),
        ("auth", Failure::AuthenticationRequired),
    ] {
        let result = Fixture::new(CODEX, mode)?.inspect(&mut checks).await?;
        assert_eq!(result.handshake, Err(failure), "{mode}");
    }
    let redacted = Fixture::new(CODEX, "secret")?
        .inspect(&mut checks)
        .await?
        .handshake?;
    assert_eq!(redacted.reported_name, None);
    assert_eq!(redacted.version, None);
    let legacy = Fixture::new(AGY, "legacy")?.inspect(&mut checks).await?;
    assert_eq!(legacy.account, Err(Failure::Unsupported));
    assert_eq!(legacy.handshake, Err(Failure::Unsupported));

    let stalled = Fixture::new(CODEX, "stall")?;
    let attempt = stalled.start(&mut checks);
    let identity = attempt.identity().clone();
    let (result, ()) =
        tokio::join!(biased; attempt.run(BUDGET), async { checks.cancel(&identity); });
    assert!(matches!(result, Err(Failure::Cancelled)));
    let timeout = stalled
        .start(&mut checks)
        .run(Duration::from_millis(500))
        .await?;
    assert_eq!(timeout.findings.handshake, Err(Failure::Timeout));

    let superseded = stalled.start(&mut checks);
    let old_id = superseded.identity().clone();
    let replacement = Fixture::new(CODEX, "ready")?;
    let (old_result, new_result) = tokio::join!(
        biased;
        superseded.run(BUDGET),
        async {
            let next = replacement.start(&mut checks);
            next.run(BUDGET).await
        }
    );
    assert!(matches!(old_result, Err(Failure::Cancelled)));
    assert!(!old_id.is_current());
    let fresh = new_result?;
    clean(&fresh.findings);
    assert!(fresh.identity.is_current());
    assert_eq!(fresh.findings.handshake?.denied_permissions, 1);
    println!("offline strict framing, rejection, exit, timeout, cancellation and reconnect passed");
    Ok(())
}

async fn independent_checks() -> Result<(), Failure> {
    let mut checks = Diagnostics::default();
    let fixture = Fixture::new(CLAUDE, "ready")?;
    let version = fixture
        .start(&mut checks)
        .version_only(BUDGET)
        .await?
        .findings;
    assert_eq!(version.installation?.to_string(), "2.1.357");
    assert_eq!(version.account, Err(Failure::NotChecked));
    assert_eq!(version.handshake, Err(Failure::NotChecked));

    let cli = Tools {
        cli: fixture.path.clone(),
        ..Tools::default()
    };
    let adapter = Tools {
        adapter: Some(fixture.path.clone()),
        ..Tools::default()
    };
    let first = checks.begin(Host::local(), CLAUDE, cli).run(BUDGET).await?;
    assert_eq!(first.findings.account, Ok(Account::SignedOut));
    assert_eq!(first.findings.handshake, Err(Failure::MissingAdapter));
    let second = checks
        .begin(Host::local(), CLAUDE, adapter)
        .run(BUDGET)
        .await?;
    assert_eq!(
        second.findings.installation,
        Err(Failure::MissingExecutable)
    );
    assert_eq!(
        second.findings.handshake?.reported_name,
        Some("claude-agent-acp")
    );

    let bad_version = Fixture::new(CODEX, "badver")?.inspect(&mut checks).await?;
    assert_eq!(bad_version.installation, Err(Failure::UnknownVersion));

    let mut shared = Diagnostics::default();
    let broken_codex = Fixture::new(CODEX, "broken")?;
    let broken_report = broken_codex.start(&mut shared).run(BUDGET).await?;
    clean(&broken_report.findings);
    assert_eq!(broken_report.findings.account, Ok(Account::Unknown));
    assert_eq!(
        broken_report.findings.handshake,
        Err(Failure::IncompatibleProtocol)
    );
    for (agent, expected_account) in [
        (OPENCODE, Err(Failure::Unsupported)),
        (CLAUDE, Ok(Account::SignedOut)),
        (AGY, Ok(Account::SignedOut)),
    ] {
        let healthy = Fixture::new(agent, "ready")?;
        let report = healthy.start(&mut shared).run(BUDGET).await?;
        clean(&report.findings);
        assert!(report.identity.is_current());
        assert_eq!(report.findings.account, expected_account);
        assert_eq!(report.findings.handshake?.denied_permissions, 1);
    }
    println!("offline version-only discovery and independent CLI/adapter availability passed");
    Ok(())
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Failure> {
    peer::dispatch()?;
    scenarios::run().await?;
    independent_checks().await?;
    walkthrough(CODEX, "codex login", [0, 180, 0]).await?;
    walkthrough(CLAUDE, "claude auth login", [2, 1, 357]).await?;
    walkthrough(AGY, "agy login", [1, 6, 4]).await?;
    walkthrough(OPENCODE, "opencode auth login", [2, 4, 1]).await?;
    protocol().await
}
