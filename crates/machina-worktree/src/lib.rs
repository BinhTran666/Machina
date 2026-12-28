//! Read-only Git worktree discovery and local change inspection.

pub mod discovery;
pub mod error;
pub mod model;
pub mod process;
pub mod status;

pub use crate::discovery::{
    RawWorktreeRecord, classify_host_path, discover_repository, parse_worktree_list_porcelain_z,
};
pub use crate::error::InspectionError;
pub use crate::model::{
    ChangeKind, ConflictKind, HeadStatus, HostKind, HostPath, InspectionFailure, InspectionOutcome,
    RepoRelativePath, RepositoryDiscovery, RepositoryId, RequestIdentity, ResponseGuard,
    StatusEntry, StatusEntryKind, UpstreamStatus, WorktreeBranch, WorktreeEntry, WorktreeId,
    WorktreeReason, WorktreeSnapshot, WorktreeStatus,
};
pub use crate::process::{
    CancellationToken, GitRunner, ProcessConfig, ProcessOutput, SafeGitRunner,
    TrustedGitExecutable, TrustedRoot,
};
pub use crate::status::{inspect_worktree_status, parse_status_porcelain_v2_z};

/// High-level read-only facade for discovering repositories and inspecting worktree status.
#[derive(Debug, Clone)]
pub struct WorktreeInspector<R: GitRunner = SafeGitRunner> {
    runner: R,
    config: ProcessConfig,
}

impl WorktreeInspector<SafeGitRunner> {
    /// Creates an inspector backed by the Git executable discovered from `PATH`.
    ///
    /// # Errors
    ///
    /// Returns [`InspectionError::MissingGitExecutable`] or
    /// [`InspectionError::UntrustedExecutable`] when no valid Git executable is available.
    pub fn with_system_git(config: ProcessConfig) -> Result<Self, InspectionError> {
        let git = TrustedGitExecutable::discover_from_env()?;
        Ok(Self::new(SafeGitRunner::new(git), config))
    }
}

impl<R: GitRunner> WorktreeInspector<R> {
    /// Creates an inspector using the supplied [`GitRunner`] and [`ProcessConfig`].
    #[must_use]
    pub fn new(runner: R, config: ProcessConfig) -> Self {
        Self { runner, config }
    }

    /// Borrows the underlying [`GitRunner`].
    #[must_use]
    pub fn runner(&self) -> &R {
        &self.runner
    }

    /// Borrows the configured [`ProcessConfig`].
    #[must_use]
    pub fn config(&self) -> &ProcessConfig {
        &self.config
    }

    /// Discovers repository identity and registered worktrees rooted at `query_root`.
    ///
    /// Always echoes `request` in both `Ok(InspectionOutcome)` and `Err(InspectionFailure)`.
    ///
    /// # Errors
    ///
    /// Returns [`InspectionFailure`] carrying `request` and the underlying [`InspectionError`].
    pub fn discover_repository(
        &self,
        request: RequestIdentity,
        query_root: &TrustedRoot,
    ) -> Result<InspectionOutcome<RepositoryDiscovery>, InspectionFailure> {
        match discovery::discover_repository(&self.runner, query_root, &self.config) {
            Ok(value) => Ok(InspectionOutcome { request, value }),
            Err(error) => Err(InspectionFailure { request, error }),
        }
    }

    /// Inspects local status for a single worktree without modifying repository state.
    ///
    /// Always echoes `request` in both `Ok(InspectionOutcome)` and `Err(InspectionFailure)`.
    ///
    /// # Errors
    ///
    /// Returns [`InspectionFailure`] carrying `request` and the underlying [`InspectionError`].
    pub fn inspect_worktree_status(
        &self,
        request: RequestIdentity,
        worktree_root: &TrustedRoot,
        worktree_id: WorktreeId,
    ) -> Result<InspectionOutcome<WorktreeStatus>, InspectionFailure> {
        match status::inspect_worktree_status(
            &self.runner,
            worktree_root,
            worktree_id,
            &self.config,
        ) {
            Ok(value) => Ok(InspectionOutcome { request, value }),
            Err(error) => Err(InspectionFailure { request, error }),
        }
    }

    /// Discovers the repository and inspects status for the worktree matching `query_root`.
    ///
    /// Always echoes `request` in both `Ok(InspectionOutcome)` and `Err(InspectionFailure)`.
    ///
    /// # Errors
    ///
    /// Returns [`InspectionFailure`] carrying `request` and the underlying [`InspectionError`].
    pub fn inspect_snapshot(
        &self,
        request: RequestIdentity,
        query_root: &TrustedRoot,
    ) -> Result<InspectionOutcome<WorktreeSnapshot>, InspectionFailure> {
        let discovery = match discovery::discover_repository(&self.runner, query_root, &self.config)
        {
            Ok(discovery) => discovery,
            Err(error) => return Err(InspectionFailure { request, error }),
        };

        let Some(matched_id) = discovery.matched_worktree_id.clone() else {
            return Err(InspectionFailure {
                request,
                error: InspectionError::WorktreeNotFound {
                    path: query_root.host_path().clone(),
                },
            });
        };

        let Some(selected_worktree) = discovery
            .worktrees
            .iter()
            .find(|entry| entry.id == matched_id)
            .cloned()
        else {
            return Err(InspectionFailure {
                request,
                error: InspectionError::WorktreeNotFound {
                    path: query_root.host_path().clone(),
                },
            });
        };

        let status = match status::inspect_worktree_status(
            &self.runner,
            query_root,
            selected_worktree.id.clone(),
            &self.config,
        ) {
            Ok(status) => status,
            Err(error) => return Err(InspectionFailure { request, error }),
        };

        Ok(InspectionOutcome {
            request,
            value: WorktreeSnapshot {
                discovery,
                selected_worktree,
                status,
            },
        })
    }
}
