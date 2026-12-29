use crate::{Account, Version, process::Output};
use serde::Deserialize;

/// A reviewed integration. The runner knows no vendor-specific commands.
pub struct Agent {
    pub id: &'static str,
    pub login: &'static str,
    pub adapter: Adapter,
    pub(crate) peer_names: &'static [&'static str],
    pub(crate) status: Option<Status>,
    pub(crate) version: fn(&str) -> Option<Version>,
}

impl Agent {
    /// A reviewed, compiled-in ACP definition with no reliable account probe.
    pub const fn builtin(
        id: &'static str,
        peer_names: &'static [&'static str],
        login: &'static str,
        args: &'static [&'static str],
        help: Help,
    ) -> Self {
        Self {
            id,
            login,
            peer_names,
            adapter: Adapter::BuiltIn { args, help },
            status: None,
            version: Version::parse,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Adapter {
    BuiltIn {
        args: &'static [&'static str],
        help: Help,
    },
    External {
        executable: &'static str,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Help {
    pub args: &'static [&'static str],
    pub marker: &'static str,
}

const ACP_SUBCOMMAND: Adapter = Adapter::BuiltIn {
    args: &["acp"],
    help: Help {
        args: &["acp", "--help"],
        marker: "acp",
    },
};

pub(crate) struct Status {
    pub args: &'static [&'static str],
    pub parse: fn(&Output) -> Account,
    // Never issue a login subcommand with an unrecognized status flag.
    pub required_flag: Option<Help>,
}

pub static OPENCODE: &Agent = &Agent {
    id: "opencode",
    peer_names: &["opencode"],
    login: "opencode auth login",
    adapter: ACP_SUBCOMMAND,
    // Listing configured providers gives no evidence about an active account.
    status: None,
    version: Version::parse,
};

pub static CLAUDE: &Agent = &Agent {
    id: "claude",
    peer_names: &["claude-agent-acp", "claude-code-acp"],
    login: "claude auth login",
    adapter: Adapter::External {
        executable: "claude-agent-acp",
    },
    status: Some(Status {
        args: &["auth", "status", "--json"],
        required_flag: None,
        parse: claude,
    }),
    version: |s| Version::parse(s.strip_suffix(" (Claude Code)")?),
};

pub static CODEX: &Agent = &Agent {
    id: "codex",
    peer_names: &["codex-acp"],
    login: "codex login",
    adapter: Adapter::External {
        executable: "codex-acp",
    },
    status: Some(Status {
        args: &["login", "status"],
        required_flag: None,
        parse: codex,
    }),
    version: |s| Version::parse(s.strip_prefix("codex-cli ")?),
};

pub static AGY: &Agent = &Agent {
    id: "agy",
    peer_names: &["agy", "antigravity", "antigravity-cli"],
    login: "agy login",
    adapter: ACP_SUBCOMMAND,
    status: Some(Status {
        args: &["login", "--status"],
        required_flag: Some(Help {
            args: &["login", "--help"],
            marker: "--status",
        }),
        parse: agy,
    }),
    version: Version::parse,
};

pub static AGENTS: &[&Agent] = &[OPENCODE, CLAUDE, CODEX, AGY];

fn claude(out: &Output) -> Account {
    #[derive(Deserialize)]
    struct StatusJson {
        #[serde(rename = "loggedIn")]
        logged_in: bool,
    }
    let status = serde_json::from_str::<StatusJson>(&out.stdout);
    match (out.code, status.map(|s| s.logged_in)) {
        (Some(0), Ok(true)) => Account::SignedIn,
        (Some(1), Ok(false)) => Account::SignedOut,
        _ => Account::Unknown,
    }
}

fn codex(out: &Output) -> Account {
    // Codex reports login status on stderr, including a masked key in some modes.
    let line = out.message();
    match out.code {
        Some(0)
            if line.starts_with("Logged in using ") && line.len() > "Logged in using ".len() =>
        {
            Account::SignedIn
        }
        Some(1) if line == "Not logged in" => Account::SignedOut,
        _ => Account::Unknown,
    }
}

fn agy(out: &Output) -> Account {
    // The advertised --status contract makes success meaningful. Exit 1
    // alone could also be a generic CLI error.
    match (out.code, out.message()) {
        (Some(0), _) => Account::SignedIn,
        (Some(1), "Not signed in" | "Not logged in" | "Signed out") => Account::SignedOut,
        _ => Account::Unknown,
    }
}

impl Version {
    /// Retain only numeric components. Some packaged builds have two triples.
    pub(crate) fn parse(raw: &str) -> Option<Self> {
        fn triple(raw: &str) -> Option<[u16; 3]> {
            let mut parts = raw.split('.');
            let mut values = [0; 3];
            for value in &mut values {
                let part = parts.next()?;
                if !part.bytes().all(|b| b.is_ascii_digit()) {
                    return None;
                }
                *value = part.parse().ok()?;
            }
            parts.next().is_none().then_some(values)
        }
        let (main, build) = match raw.split_once('-') {
            Some((main, build)) => (main, Some(triple(build)?)),
            None => (raw, None),
        };
        Some(Self {
            release: triple(main)?,
            build,
        })
    }
}

impl std::fmt::Display for Version {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let [a, b, c] = self.release;
        write!(f, "{a}.{b}.{c}")?;
        if let Some([x, y, z]) = self.build {
            write!(f, "-{x}.{y}.{z}")?;
        }
        Ok(())
    }
}
