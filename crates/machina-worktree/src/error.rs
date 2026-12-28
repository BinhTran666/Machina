//! Error taxonomy for read-only Git worktree discovery and status inspection.

use std::error::Error;
use std::fmt;

use crate::model::HostPath;

/// Errors returned by repository discovery, Git process execution, and status inspection.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InspectionError {
    /// The configured Git executable failed trust validation.
    UntrustedExecutable {
        /// Path that failed validation.
        path: HostPath,
        /// Human-readable reason the executable was rejected.
        reason: String,
    },
    /// The requested working directory or repository root failed trust validation.
    UntrustedRoot {
        /// Path that failed validation.
        path: HostPath,
        /// Human-readable reason the root was rejected.
        reason: String,
    },
    /// No usable Git executable was found at the expected location.
    MissingGitExecutable {
        /// Missing executable path (or empty path when absent from `PATH`).
        path: HostPath,
    },
    /// The inspected path does not belong to a Git repository.
    NotARepository {
        /// Path passed to discovery.
        path: HostPath,
    },
    /// The repository is bare and has no working tree to inspect for local changes.
    BareRepository {
        /// Path passed to discovery.
        path: HostPath,
        /// Common Git directory reported for the bare repository.
        common_git_dir: HostPath,
    },
    /// A previously observed repository or directory disappeared during inspection.
    RepositoryDisappeared {
        /// Path that disappeared.
        path: HostPath,
    },
    /// No discovered worktree matches the requested path or identifier.
    WorktreeNotFound {
        /// Path or lookup target that could not be matched.
        path: HostPath,
    },
    /// A Git subprocess exceeded its configured timeout.
    TimedOut {
        /// Command summary without secrets.
        command: String,
        /// Timeout threshold in milliseconds.
        timeout_ms: u64,
    },
    /// Execution was cancelled through a cancellation token.
    Cancelled {
        /// Command summary without secrets.
        command: String,
    },
    /// Subprocess output exceeded the configured byte limit.
    OutputLimitExceeded {
        /// Command summary without secrets.
        command: String,
        /// Configured byte ceiling.
        limit_bytes: usize,
    },
    /// Git emitted output that could not be parsed cleanly.
    MalformedOutput {
        /// Command summary without secrets.
        command: String,
        /// Parser failure description.
        detail: String,
    },
    /// Git exited with a non-zero status code or failed to report one.
    GitFailed {
        /// Command summary without secrets.
        command: String,
        /// Process exit code, when available.
        exit_code: Option<i32>,
        /// Sanitized stderr excerpt.
        stderr: String,
    },
    /// Underlying operating-system I/O error.
    Io {
        /// Operation context.
        context: String,
        /// Error message.
        message: String,
    },
    /// Temporary Stage 1 placeholder for unimplemented modules.
    NotImplemented {
        /// Component name that has not yet been implemented.
        component: &'static str,
    },
}

impl fmt::Display for InspectionError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::UntrustedExecutable { path, reason } => {
                write!(
                    f,
                    "untrusted git executable '{}': {reason}",
                    path.sanitized_display()
                )
            }
            Self::UntrustedRoot { path, reason } => {
                write!(f, "untrusted root '{}': {reason}", path.sanitized_display())
            }
            Self::MissingGitExecutable { path } => {
                write!(f, "missing git executable '{}'", path.sanitized_display())
            }
            Self::NotARepository { path } => {
                write!(f, "not a git repository '{}'", path.sanitized_display())
            }
            Self::BareRepository {
                path,
                common_git_dir,
            } => {
                write!(
                    f,
                    "bare git repository '{}' (common dir '{}')",
                    path.sanitized_display(),
                    common_git_dir.sanitized_display()
                )
            }
            Self::RepositoryDisappeared { path } => {
                write!(
                    f,
                    "git repository disappeared '{}'",
                    path.sanitized_display()
                )
            }
            Self::WorktreeNotFound { path } => {
                write!(f, "worktree not found '{}'", path.sanitized_display())
            }
            Self::TimedOut {
                command,
                timeout_ms,
            } => {
                write!(f, "git command '{command}' timed out after {timeout_ms} ms")
            }
            Self::Cancelled { command } => {
                write!(f, "git command '{command}' was cancelled")
            }
            Self::OutputLimitExceeded {
                command,
                limit_bytes,
            } => {
                write!(
                    f,
                    "git command '{command}' exceeded output limit of {limit_bytes} bytes"
                )
            }
            Self::MalformedOutput { command, detail } => {
                write!(f, "malformed output from '{command}': {detail}")
            }
            Self::GitFailed {
                command,
                exit_code,
                stderr,
            } => match exit_code {
                Some(code) => write!(
                    f,
                    "git command '{command}' failed with exit {code}: {stderr}"
                ),
                None => write!(
                    f,
                    "git command '{command}' failed without exit code: {stderr}"
                ),
            },
            Self::Io { context, message } => {
                write!(f, "i/o error during {context}: {message}")
            }
            Self::NotImplemented { component } => {
                write!(f, "component '{component}' is not implemented yet")
            }
        }
    }
}

impl Error for InspectionError {}
