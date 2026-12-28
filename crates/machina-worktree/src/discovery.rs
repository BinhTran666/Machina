//! Repository identity and worktree discovery plus NUL-delimited porcelain parsing.

use crate::error::InspectionError;
use crate::model::{HostKind, RepositoryDiscovery, WorktreeReason};
use crate::process::{GitRunner, ProcessConfig, TrustedRoot};

/// Raw parsed record emitted by `git worktree list --porcelain -z`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RawWorktreeRecord {
    /// Exact raw path bytes reported on the `worktree ` line.
    pub path_bytes: Vec<u8>,
    /// Commit OID reported on the `HEAD ` line, if present.
    pub head_oid: Option<String>,
    /// Full branch ref reported on the `branch ` line, if present.
    pub branch_ref: Option<String>,
    /// Whether the `detached` flag was present.
    pub detached: bool,
    /// Whether the `bare` flag was present.
    pub bare: bool,
    /// Optional lock status and reason.
    pub locked: Option<WorktreeReason>,
    /// Optional prunable status and reason.
    pub prunable: Option<WorktreeReason>,
}

/// Classifies the [`HostKind`] indicated by a raw path byte slice.
///
/// Stage 1 provides minimal prefix detection; Stage 2 expands full Windows/WSL/Unix handling.
#[must_use]
pub fn classify_host_path(raw: &[u8]) -> HostKind {
    if raw.starts_with(br"\\wsl$\") || raw.starts_with(br"\\wsl.localhost\") {
        return HostKind::Wsl { distro: None };
    }
    if raw.len() >= 3
        && raw[0].is_ascii_alphabetic()
        && raw[1] == b':'
        && (raw[2] == b'\\' || raw[2] == b'/')
    {
        return HostKind::WindowsNative;
    }
    if raw.starts_with(b"/") {
        return HostKind::Unix;
    }
    HostKind::current()
}

/// Parses raw bytes emitted by `git worktree list --porcelain -z`.
///
/// # Errors
///
/// Returns [`InspectionError::MalformedOutput`] when records cannot be decoded cleanly,
/// or [`InspectionError::NotImplemented`] until Stage 2 implements the parser.
pub fn parse_worktree_list_porcelain_z(
    _raw: &[u8],
) -> Result<Vec<RawWorktreeRecord>, InspectionError> {
    Err(InspectionError::NotImplemented {
        component: "discovery",
    })
}

/// Discovers repository identity and registered worktrees rooted at `query_root`.
///
/// # Errors
///
/// Returns an [`InspectionError`] when `query_root` is not a usable repository,
/// subprocess execution fails, output is malformed, or until Stage 2 implements discovery.
pub fn discover_repository(
    _runner: &dyn GitRunner,
    _query_root: &TrustedRoot,
    _config: &ProcessConfig,
) -> Result<RepositoryDiscovery, InspectionError> {
    Err(InspectionError::NotImplemented {
        component: "discovery",
    })
}
