//! Execution-host diagnostics and reusable ACP sessions. Each diagnostic
//! attempt is single-use. Use [session::Connection] for a live conversation.

mod acp;
mod agents;
mod attempts;
mod process;
pub mod session;

pub use agents::{AGENTS, AGY, Adapter, Agent, CLAUDE, CODEX, Help, OPENCODE};
pub use attempts::{Attempt, Diagnostics, Host, Identity, Login};

use process::Program;
use std::{
    path::{Path, PathBuf},
    time::Duration,
};

/// Absolute paths supplied by the trusted host, never by the repository.
/// For Windows npm shims use the native binary or Node and its JS entry point.
#[derive(Clone, Default)]
pub struct Tools {
    pub cli: PathBuf,
    pub adapter: Option<PathBuf>,
    pub adapter_script: Option<PathBuf>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Failure {
    NotChecked,
    UnexpectedAdapter,
    MissingExecutable,
    MissingAdapter,
    UnsafePath,
    Unavailable,
    Unsupported,
    UnknownVersion,
    IncompatibleProtocol,
    Malformed,
    Oversized,
    UnmatchedResponse,
    Rejected,
    AuthenticationRequired,
    Exited,
    Cancelled,
    Timeout,
    WrongHost,
    WrongSession,
    Busy,
    StaleRequest,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Version {
    pub release: [u16; 3],
    pub build: Option<[u16; 3]>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Account {
    SignedIn,
    SignedOut,
    Unknown,
}

/// Evidence of an ACP v1 exchange only. No session or account is authenticated.
#[derive(Debug, PartialEq, Eq)]
pub struct Handshake {
    pub reported_name: Option<&'static str>,
    pub version: Option<Version>,
    pub load_session: bool,
    pub auth_methods: usize,
    pub denied_permissions: usize,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Findings {
    pub installation: Result<Version, Failure>,
    pub account: Result<Account, Failure>,
    pub adapter: Adapter,
    pub handshake: Result<Handshake, Failure>,
}

pub struct Report {
    pub identity: Identity,
    pub findings: Findings,
}

impl Login {
    /// Call only after the user returns from their own terminal. An unknown
    /// account or unsupported status leaves verification pending.
    pub async fn recheck(self, budget: Duration) -> Result<Report, Failure> {
        if !self.identity().is_current() {
            return Err(Failure::Cancelled);
        }
        if !self.is_pending() {
            return Err(Failure::Timeout);
        }
        self.attempt.run(budget).await
    }
}

impl Attempt {
    /// Run only the CLI's version command. No account or adapter probe.
    pub async fn version_only(self, budget: Duration) -> Result<Report, Failure> {
        self.execute(budget, true).await
    }

    /// Run on the selected execution host. Dropping this future stops its children.
    pub async fn run(self, budget: Duration) -> Result<Report, Failure> {
        self.execute(budget, false).await
    }

    async fn execute(self, budget: Duration, version_only: bool) -> Result<Report, Failure> {
        if !self.identity.is_current() {
            return Err(Failure::Cancelled);
        }
        if self.identity.host != Host::local() {
            return Err(Failure::WrongHost);
        }
        let mut revoked = self.identity.revoked.clone();
        let findings = tokio::select! {
            biased;
            _ = revoked.changed() => return Err(Failure::Cancelled),
            result = self.inspect(budget, version_only) => result?,
        };
        if !self.identity.is_current() {
            return Err(Failure::Cancelled);
        }
        Ok(Report {
            identity: self.identity,
            findings,
        })
    }

    async fn inspect(&self, budget: Duration, version_only: bool) -> Result<Findings, Failure> {
        let (_scratch, dir) = neutral_directory()?;
        let agent = self.identity.agent;
        let cli = Program::new(&self.tools.cli, None, Failure::MissingExecutable);
        let cli = cli.as_ref().map_err(|e| *e);
        let version = limit(budget, async {
            let out = cli?.probe(&dir, &["--version"]).await?;
            if out.code != Some(0) {
                return Err(Failure::Unavailable);
            }
            (agent.version)(&out.stdout).ok_or(Failure::UnknownVersion)
        });
        if version_only {
            return Ok(Findings {
                installation: version.await,
                account: Err(Failure::NotChecked),
                adapter: agent.adapter,
                handshake: Err(Failure::NotChecked),
            });
        }
        let (installation, account, handshake) = tokio::join!(
            version,
            limit(budget, account(agent, cli, &dir)),
            limit(budget, async {
                let (program, args) = self.tools.resolve(agent, &dir).await?;
                acp::initialize(agent, &program, &dir, args).await
            }),
        );
        Ok(Findings {
            installation,
            account,
            adapter: agent.adapter,
            handshake,
        })
    }
}

fn neutral_directory() -> Result<(tempfile::TempDir, PathBuf), Failure> {
    let scratch = tempfile::tempdir()?;
    let dir = scratch.path().canonicalize()?;
    if dir
        .ancestors()
        .any(|p| p.join(".git").try_exists().unwrap_or(true))
    {
        return Err(Failure::UnsafePath);
    }
    Ok((scratch, dir))
}

impl Tools {
    async fn resolve(
        &self,
        agent: &Agent,
        dir: &Path,
    ) -> Result<(Program, &'static [&'static str]), Failure> {
        match agent.adapter {
            Adapter::BuiltIn { args, help } => {
                let program = Program::new(&self.cli, None, Failure::MissingExecutable)?;
                help.check(&program, dir).await?;
                Ok((program, args))
            }
            Adapter::External { .. } => {
                let path = self.adapter.as_deref().ok_or(Failure::MissingAdapter)?;
                let program = Program::new(
                    path,
                    self.adapter_script.as_deref(),
                    Failure::MissingAdapter,
                )?;
                Ok((program, &[]))
            }
        }
    }
}

async fn account(
    agent: &Agent,
    cli: Result<&Program, Failure>,
    dir: &Path,
) -> Result<Account, Failure> {
    let status = agent.status.as_ref().ok_or(Failure::Unsupported)?;
    let program = cli?;
    if let Some(help) = status.required_flag {
        help.check(program, dir).await?;
    }
    let out = program.probe(dir, status.args).await?;
    Ok((status.parse)(&out))
}

impl Help {
    async fn check(self, program: &Program, dir: &Path) -> Result<(), Failure> {
        if program.probe(dir, self.args).await?.advertises(self.marker) {
            Ok(())
        } else {
            Err(Failure::Unsupported)
        }
    }
}

async fn limit<T>(
    budget: Duration,
    task: impl Future<Output = Result<T, Failure>>,
) -> Result<T, Failure> {
    tokio::time::timeout(budget, task)
        .await
        .map_err(|_| Failure::Timeout)?
}
