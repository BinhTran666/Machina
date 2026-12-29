use crate::{Agent, Tools};
use std::{
    collections::HashMap,
    ffi::OsString,
    time::{Duration, Instant},
};
use tokio::sync::watch;

#[derive(Clone, PartialEq, Eq, Hash)]
pub enum Host {
    Windows,
    MacOS,
    Linux,
    Wsl(OsString),
}

impl Host {
    pub fn local() -> Self {
        if cfg!(windows) {
            Self::Windows
        } else if cfg!(target_os = "macos") {
            Self::MacOS
        } else if let Some(distro) = std::env::var_os("WSL_DISTRO_NAME") {
            Self::Wsl(distro)
        } else {
            Self::Linux
        }
    }
}

/// The channel itself identifies an attempt, even after a registry restart.
/// Closing its sole sender revokes every copy, including queued results.
#[derive(Clone)]
pub struct Identity {
    pub(crate) host: Host,
    pub(crate) agent: &'static Agent,
    pub(crate) revoked: watch::Receiver<()>,
}

impl Identity {
    pub fn host(&self) -> &Host {
        &self.host
    }
    pub fn agent(&self) -> &'static Agent {
        self.agent
    }

    pub fn is_current(&self) -> bool {
        self.revoked.has_changed().is_ok()
    }
}

#[derive(Default)]
pub struct Diagnostics {
    active: HashMap<(Host, &'static str), watch::Sender<()>>,
}

impl Diagnostics {
    pub fn begin(&mut self, host: Host, agent: &'static Agent, tools: Tools) -> Attempt {
        let (sender, revoked) = watch::channel(());
        self.active.insert((host.clone(), agent.id), sender);
        Attempt {
            identity: Identity {
                host,
                agent,
                revoked,
            },
            tools,
        }
    }

    pub fn disconnect(&mut self, host: &Host) {
        self.active.retain(|(target, _), _| target != host);
    }

    pub fn cancel(&mut self, identity: &Identity) {
        let key = (identity.host.clone(), identity.agent.id);
        if self
            .active
            .get(&key)
            .is_some_and(|tx| tx.subscribe().same_channel(&identity.revoked))
        {
            self.active.remove(&key);
        }
    }
}

pub struct Attempt {
    pub(crate) identity: Identity,
    pub(crate) tools: Tools,
}

impl Attempt {
    pub fn identity(&self) -> &Identity {
        &self.identity
    }

    /// Begin an external handoff. This never spawns a login process or accepts credentials.
    pub fn login(self, timeout: Duration) -> Login {
        Login {
            attempt: self,
            started: Instant::now(),
            timeout,
        }
    }
}

pub struct Login {
    pub(crate) attempt: Attempt,
    started: Instant,
    timeout: Duration,
}

impl Login {
    pub fn identity(&self) -> &Identity {
        self.attempt.identity()
    }

    pub fn is_pending(&self) -> bool {
        self.identity().is_current() && self.started.elapsed() < self.timeout
    }

    pub fn command(&self) -> Option<&'static str> {
        self.is_pending().then_some(self.identity().agent.login)
    }
}
