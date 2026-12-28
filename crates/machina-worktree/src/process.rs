//! Safe Git subprocess execution boundaries and runner trait seam.

use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use crate::error::InspectionError;
use crate::model::{HostKind, HostPath};

const DEFAULT_TIMEOUT: Duration = Duration::from_secs(10);
const DEFAULT_MAX_OUTPUT_BYTES: usize = 16 * 1024 * 1024;

/// Validated path to a Git executable approved for subprocess execution.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrustedGitExecutable {
    path: PathBuf,
    host_path: HostPath,
}

impl TrustedGitExecutable {
    /// Validates and wraps a Git executable path.
    ///
    /// # Errors
    ///
    /// Returns [`InspectionError::UntrustedExecutable`] if the path is not absolute,
    /// or [`InspectionError::MissingGitExecutable`] if it does not refer to an existing file.
    pub fn from_path(path: PathBuf) -> Result<Self, InspectionError> {
        let host_path = HostPath::from_path_buf(path.clone(), HostKind::current());
        if !path.is_absolute() {
            return Err(InspectionError::UntrustedExecutable {
                path: host_path,
                reason: String::from("executable path must be absolute"),
            });
        }
        if !path.is_file() {
            return Err(InspectionError::MissingGitExecutable { path: host_path });
        }
        Ok(Self { path, host_path })
    }

    /// Discovers a trusted Git executable from the current process `PATH`.
    ///
    /// # Errors
    ///
    /// Returns [`InspectionError::MissingGitExecutable`] if no executable is found on `PATH`,
    /// or [`InspectionError::UntrustedExecutable`] if a candidate fails validation.
    pub fn discover_from_env() -> Result<Self, InspectionError> {
        let binary_name = if cfg!(windows) { "git.exe" } else { "git" };
        if let Some(paths) = std::env::var_os("PATH") {
            for dir in std::env::split_paths(&paths) {
                let candidate = dir.join(binary_name);
                if candidate.is_file() {
                    return Self::from_path(candidate);
                }
            }
        }
        Err(InspectionError::MissingGitExecutable {
            path: HostPath::from_raw_bytes(binary_name.as_bytes().to_vec(), HostKind::current()),
        })
    }

    /// Returns the filesystem path of the executable.
    #[must_use]
    pub fn as_path(&self) -> &Path {
        &self.path
    }

    /// Returns the host-qualified identity path of the executable.
    #[must_use]
    pub fn host_path(&self) -> &HostPath {
        &self.host_path
    }
}

/// Validated directory root approved as a working directory for Git subprocesses.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrustedRoot {
    path: PathBuf,
    host_path: HostPath,
}

impl TrustedRoot {
    /// Validates and wraps a directory root path.
    ///
    /// # Errors
    ///
    /// Returns [`InspectionError::UntrustedRoot`] if the path is not absolute or does not refer
    /// to an existing directory.
    pub fn from_path(path: PathBuf) -> Result<Self, InspectionError> {
        let host_path = HostPath::from_path_buf(path.clone(), HostKind::current());
        if !path.is_absolute() {
            return Err(InspectionError::UntrustedRoot {
                path: host_path,
                reason: String::from("root path must be absolute"),
            });
        }
        if !path.is_dir() {
            return Err(InspectionError::UntrustedRoot {
                path: host_path,
                reason: String::from("root path must be an existing directory"),
            });
        }
        Ok(Self { path, host_path })
    }

    /// Returns the filesystem path of the trusted root.
    #[must_use]
    pub fn as_path(&self) -> &Path {
        &self.path
    }

    /// Returns the host-qualified identity path of the trusted root.
    #[must_use]
    pub fn host_path(&self) -> &HostPath {
        &self.host_path
    }
}

/// Cloneable cooperative cancellation flag for Git subprocess execution.
#[derive(Debug, Clone, Default)]
pub struct CancellationToken {
    cancelled: Arc<AtomicBool>,
}

impl CancellationToken {
    /// Creates a new uncancelled token.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Signals cancellation to all clones of this token.
    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::Release);
    }

    /// Returns `true` after [`Self::cancel`] has been called on any clone.
    #[must_use]
    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Acquire)
    }
}

/// Execution limits and cancellation controls for a Git subprocess invocation.
#[derive(Debug, Clone)]
pub struct ProcessConfig {
    /// Maximum wall-clock duration allowed for a single Git invocation.
    pub timeout: Duration,
    /// Maximum combined output size permitted before aborting.
    pub max_output_bytes: usize,
    /// Optional cooperative cancellation token.
    pub cancellation: Option<CancellationToken>,
}

impl Default for ProcessConfig {
    fn default() -> Self {
        Self {
            timeout: DEFAULT_TIMEOUT,
            max_output_bytes: DEFAULT_MAX_OUTPUT_BYTES,
            cancellation: None,
        }
    }
}

/// Captured raw output from a completed Git subprocess.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProcessOutput {
    /// Raw stdout bytes.
    pub stdout: Vec<u8>,
    /// Raw stderr bytes.
    pub stderr: Vec<u8>,
    /// Exit status code returned by the subprocess.
    pub exit_code: i32,
}

/// Seam for running read-only Git commands against a [`TrustedRoot`].
pub trait GitRunner: Send + Sync {
    /// Executes Git with `args` in `cwd` under the limits in `config`.
    ///
    /// # Errors
    ///
    /// Returns an [`InspectionError`] when execution fails, times out, is cancelled,
    /// or exceeds output limits.
    fn run_git(
        &self,
        cwd: &TrustedRoot,
        args: &[&OsStr],
        config: &ProcessConfig,
    ) -> Result<ProcessOutput, InspectionError>;
}

/// Production [`GitRunner`] backed by a [`TrustedGitExecutable`].
#[derive(Debug, Clone)]
pub struct SafeGitRunner {
    git_executable: TrustedGitExecutable,
}

impl SafeGitRunner {
    /// Creates a new runner pinned to `git_executable`.
    #[must_use]
    pub fn new(git_executable: TrustedGitExecutable) -> Self {
        Self { git_executable }
    }

    /// Returns the trusted Git executable pinned to this runner.
    #[must_use]
    pub fn git_executable(&self) -> &TrustedGitExecutable {
        &self.git_executable
    }
}

impl GitRunner for SafeGitRunner {
    fn run_git(
        &self,
        _cwd: &TrustedRoot,
        _args: &[&OsStr],
        _config: &ProcessConfig,
    ) -> Result<ProcessOutput, InspectionError> {
        Err(InspectionError::NotImplemented {
            component: "process",
        })
    }
}
