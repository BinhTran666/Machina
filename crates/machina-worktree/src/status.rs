//! Read-only worktree status inspection and NUL-delimited porcelain v2 parsing.

use crate::error::InspectionError;
use crate::model::{WorktreeId, WorktreeStatus};
use crate::process::{GitRunner, ProcessConfig, TrustedRoot};

/// Parses raw bytes emitted by `git status --porcelain=v2 --branch -z`.
///
/// # Errors
///
/// Returns [`InspectionError::MalformedOutput`] when records cannot be decoded cleanly,
/// or [`InspectionError::NotImplemented`] until Stage 2 implements the parser.
pub fn parse_status_porcelain_v2_z(
    _raw: &[u8],
    _worktree_id: WorktreeId,
) -> Result<WorktreeStatus, InspectionError> {
    Err(InspectionError::NotImplemented {
        component: "status",
    })
}

/// Inspects local status for the worktree at `worktree_root` without mutating repository state.
///
/// # Errors
///
/// Returns an [`InspectionError`] when subprocess execution fails, output is malformed,
/// or until Stage 2 implements status inspection.
pub fn inspect_worktree_status(
    _runner: &dyn GitRunner,
    _worktree_root: &TrustedRoot,
    _worktree_id: WorktreeId,
    _config: &ProcessConfig,
) -> Result<WorktreeStatus, InspectionError> {
    Err(InspectionError::NotImplemented {
        component: "status",
    })
}
