//! Safe Git subprocess execution boundaries and runner trait seam.

use std::ffi::OsStr;
use std::io::{self, Read};
use std::path::{Component, Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use crate::error::InspectionError;
use crate::model::{HostKind, HostPath};

const DEFAULT_TIMEOUT: Duration = Duration::from_secs(10);
const DEFAULT_MAX_OUTPUT_BYTES: usize = 16 * 1024 * 1024;
const POLL_INTERVAL: Duration = Duration::from_millis(5);
const READ_BUFFER_BYTES: usize = 8 * 1024;
const MAX_COMMAND_SUMMARY_LEN: usize = 240;
const MAX_STDERR_EXCERPT_BYTES: usize = 1024;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Git configuration overrides applied before caller arguments to keep execution read-only
/// and prevent local repositories from executing helper commands.
///
/// Intentionally does **not** set `safe.directory=*` so Git's ownership checks remain enforced.
const GIT_SAFETY_CONFIG_ARGS: &[&str] = &[
    "core.fsmonitor=false",
    "core.untrackedCache=false",
    "core.pager=",
    "core.editor=",
    "core.sshCommand=",
    "core.askPass=",
    "core.hooksPath=",
    "core.quotepath=false",
    "credential.helper=",
    "diff.external=",
    "diff.textconv=",
    "protocol.ext.allow=never",
    "filter.lfs.smudge=",
    "filter.lfs.clean=",
    "filter.lfs.process=",
    "gc.auto=0",
    "maintenance.auto=false",
];

/// Environment variables stripped before spawning Git so inherited overrides cannot redirect
/// repository discovery, inject config, or trigger external helpers.
const STRIPPED_GIT_ENV_VARS: &[&str] = &[
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_COMMON_DIR",
    "GIT_CONFIG",
    "GIT_CONFIG_PARAMETERS",
    "GIT_CONFIG_COUNT",
    "GIT_EXTERNAL_DIFF",
    "GIT_SSH",
    "GIT_SSH_COMMAND",
    "GIT_PAGER",
    "PAGER",
    "GIT_EDITOR",
    "EDITOR",
    "VISUAL",
    "GIT_ASKPASS",
    "SSH_ASKPASS",
    "GIT_FSMONITOR_TEST",
];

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
    /// Returns [`InspectionError::UntrustedExecutable`] if the path is empty, contains NUL bytes,
    /// is relative, contains `..` traversal, is not a regular file, or fails platform
    /// executability checks, or [`InspectionError::MissingGitExecutable`] if it does not exist.
    pub fn from_path(path: PathBuf) -> Result<Self, InspectionError> {
        let host = HostKind::current();
        let initial_host_path = HostPath::from_path_buf(path.clone(), host.clone());
        if let Err(reason) = validate_raw_path(&path) {
            return Err(InspectionError::UntrustedExecutable {
                path: initial_host_path,
                reason: String::from(reason),
            });
        }

        let metadata = match std::fs::metadata(&path) {
            Ok(meta) => meta,
            Err(err) if err.kind() == io::ErrorKind::NotFound => {
                return Err(InspectionError::MissingGitExecutable {
                    path: initial_host_path,
                });
            }
            Err(err) => {
                return Err(InspectionError::UntrustedExecutable {
                    path: initial_host_path,
                    reason: format!("cannot inspect executable metadata: {err}"),
                });
            }
        };

        if !metadata.is_file() {
            return Err(InspectionError::UntrustedExecutable {
                path: initial_host_path,
                reason: String::from("executable path must be a regular file"),
            });
        }
        if let Err(reason) = validate_executable_file(&path, &metadata) {
            return Err(InspectionError::UntrustedExecutable {
                path: initial_host_path,
                reason: String::from(reason),
            });
        }

        let canonical = match std::fs::canonicalize(&path) {
            Ok(canon) => canon,
            Err(err) if err.kind() == io::ErrorKind::NotFound => {
                return Err(InspectionError::MissingGitExecutable {
                    path: initial_host_path,
                });
            }
            Err(err) => {
                return Err(InspectionError::UntrustedExecutable {
                    path: initial_host_path,
                    reason: format!("cannot canonicalize executable path: {err}"),
                });
            }
        };
        let normalized = normalize_canonical_path(canonical.clone());
        let resolved = if normalized.is_file() {
            normalized
        } else {
            canonical
        };
        let canonical_meta = match std::fs::metadata(&resolved) {
            Ok(meta) => meta,
            Err(err) if err.kind() == io::ErrorKind::NotFound => {
                return Err(InspectionError::MissingGitExecutable {
                    path: initial_host_path,
                });
            }
            Err(err) => {
                return Err(InspectionError::UntrustedExecutable {
                    path: initial_host_path,
                    reason: format!("cannot inspect canonical executable metadata: {err}"),
                });
            }
        };
        if !canonical_meta.is_file() {
            return Err(InspectionError::UntrustedExecutable {
                path: HostPath::from_path_buf(resolved, host),
                reason: String::from("canonical executable path must be a regular file"),
            });
        }
        if let Err(reason) = validate_executable_file(&resolved, &canonical_meta) {
            return Err(InspectionError::UntrustedExecutable {
                path: HostPath::from_path_buf(resolved, host),
                reason: String::from(reason),
            });
        }

        let host_path = HostPath::from_path_buf(resolved.clone(), host);
        Ok(Self {
            path: resolved,
            host_path,
        })
    }

    /// Discovers a trusted Git executable from the current process `PATH`.
    ///
    /// Empty, relative, and traversal-containing `PATH` entries are skipped to prevent
    /// current-directory hijacking.
    ///
    /// # Errors
    ///
    /// Returns [`InspectionError::MissingGitExecutable`] if no executable is found on `PATH`,
    /// or [`InspectionError::UntrustedExecutable`] if candidates exist but fail validation.
    pub fn discover_from_env() -> Result<Self, InspectionError> {
        let binary_name = if cfg!(windows) { "git.exe" } else { "git" };
        let mut first_untrusted = None;

        if let Some(paths) = std::env::var_os("PATH") {
            for dir in std::env::split_paths(&paths) {
                if validate_raw_path(&dir).is_err() {
                    continue;
                }
                let candidate = dir.join(binary_name);
                match Self::from_path(candidate) {
                    Ok(executable) => return Ok(executable),
                    Err(InspectionError::MissingGitExecutable { .. }) => {}
                    Err(err) => {
                        if first_untrusted.is_none() {
                            first_untrusted = Some(err);
                        }
                    }
                }
            }
        }

        if let Some(err) = first_untrusted {
            return Err(err);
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
    /// Returns [`InspectionError::UntrustedRoot`] if the path is empty, contains NUL bytes,
    /// is relative, contains `..` traversal, or does not refer to an existing directory.
    pub fn from_path(path: PathBuf) -> Result<Self, InspectionError> {
        let host = HostKind::current();
        let initial_host_path = HostPath::from_path_buf(path.clone(), host.clone());
        if let Err(reason) = validate_raw_path(&path) {
            return Err(InspectionError::UntrustedRoot {
                path: initial_host_path,
                reason: String::from(reason),
            });
        }

        let metadata = match std::fs::metadata(&path) {
            Ok(meta) => meta,
            Err(err) => {
                return Err(InspectionError::UntrustedRoot {
                    path: initial_host_path,
                    reason: format!("root path is not accessible: {err}"),
                });
            }
        };
        if !metadata.is_dir() {
            return Err(InspectionError::UntrustedRoot {
                path: initial_host_path,
                reason: String::from("root path must be an existing directory"),
            });
        }

        let canonical = match std::fs::canonicalize(&path) {
            Ok(canon) => canon,
            Err(err) => {
                return Err(InspectionError::UntrustedRoot {
                    path: initial_host_path,
                    reason: format!("cannot canonicalize root path: {err}"),
                });
            }
        };
        let normalized = normalize_canonical_path(canonical.clone());
        let resolved = if normalized.is_dir() {
            normalized
        } else {
            canonical
        };
        if !resolved.is_dir() {
            return Err(InspectionError::UntrustedRoot {
                path: HostPath::from_path_buf(resolved, host),
                reason: String::from("canonical root path must be an existing directory"),
            });
        }

        let host_path = HostPath::from_path_buf(resolved.clone(), host);
        Ok(Self {
            path: resolved,
            host_path,
        })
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
    /// Returns `Ok(ProcessOutput)` whenever the subprocess runs to completion with a numeric
    /// exit code (including non-zero codes such as `128`).
    ///
    /// # Errors
    ///
    /// Returns an [`InspectionError`] when pre-checks fail, the process is terminated without
    /// an exit code, execution fails, times out, is cancelled, or exceeds output limits.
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
        cwd: &TrustedRoot,
        args: &[&OsStr],
        config: &ProcessConfig,
    ) -> Result<ProcessOutput, InspectionError> {
        let command = command_summary(args);

        if is_cancelled(config) {
            return Err(InspectionError::Cancelled { command });
        }
        if !cwd.as_path().is_dir() {
            return Err(InspectionError::RepositoryDisappeared {
                path: cwd.host_path().clone(),
            });
        }
        if !self.git_executable.as_path().is_file() {
            return Err(InspectionError::MissingGitExecutable {
                path: self.git_executable.host_path().clone(),
            });
        }

        let mut cmd = build_git_command(self.git_executable.as_path(), cwd.as_path(), args);
        run_command_bounded(&mut cmd, &command, config)
    }
}

fn build_git_command(git_executable: &Path, cwd: &Path, args: &[&OsStr]) -> Command {
    let mut cmd = Command::new(git_executable);
    cmd.current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    apply_platform_spawn_flags(&mut cmd);
    apply_git_safety_args(&mut cmd);
    cmd.args(args);
    apply_git_safety_env(&mut cmd);

    cmd
}

fn apply_git_safety_args(cmd: &mut Command) {
    cmd.arg("--no-optional-locks");
    for entry in GIT_SAFETY_CONFIG_ARGS {
        cmd.arg("-c").arg(entry);
    }
}

fn apply_git_safety_env(cmd: &mut Command) {
    for var in STRIPPED_GIT_ENV_VARS {
        cmd.env_remove(var);
    }
    let global_config_null = if cfg!(windows) { "NUL" } else { "/dev/null" };
    cmd.env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GCM_INTERACTIVE", "never")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", global_config_null);
}

#[cfg(windows)]
fn apply_platform_spawn_flags(cmd: &mut Command) {
    use std::os::windows::process::CommandExt;
    cmd.creation_flags(CREATE_NO_WINDOW);
}

#[cfg(not(windows))]
fn apply_platform_spawn_flags(_cmd: &mut Command) {}

struct StreamReaders {
    stdout: JoinHandle<io::Result<Vec<u8>>>,
    stderr: JoinHandle<io::Result<Vec<u8>>>,
    limit_exceeded: Arc<AtomicBool>,
    stop_reading: Arc<AtomicBool>,
}

impl StreamReaders {
    fn abort_and_join(self, child: &mut Child) {
        self.stop_reading.store(true, Ordering::Release);
        kill_and_reap(child);
        drop(self.stdout.join());
        drop(self.stderr.join());
    }

    fn finish(self) -> Result<(Vec<u8>, Vec<u8>, bool), InspectionError> {
        let stdout = join_reader(self.stdout, "stdout")?;
        let stderr = join_reader(self.stderr, "stderr")?;
        let exceeded = self.limit_exceeded.load(Ordering::Acquire);
        Ok((stdout, stderr, exceeded))
    }
}

fn spawn_stream_readers(
    child: &mut Child,
    max_output_bytes: usize,
) -> Result<StreamReaders, InspectionError> {
    let Some(stdout_pipe) = child.stdout.take() else {
        kill_and_reap(child);
        return Err(InspectionError::Io {
            context: String::from("capture subprocess stdout"),
            message: String::from("stdout pipe was not available"),
        });
    };
    let Some(stderr_pipe) = child.stderr.take() else {
        kill_and_reap(child);
        return Err(InspectionError::Io {
            context: String::from("capture subprocess stderr"),
            message: String::from("stderr pipe was not available"),
        });
    };

    let total_bytes = Arc::new(AtomicUsize::new(0));
    let limit_exceeded = Arc::new(AtomicBool::new(false));
    let stop_reading = Arc::new(AtomicBool::new(false));

    let stdout = match spawn_reader_thread(
        "machina-git-stdout",
        stdout_pipe,
        Arc::clone(&total_bytes),
        Arc::clone(&limit_exceeded),
        Arc::clone(&stop_reading),
        max_output_bytes,
    ) {
        Ok(handle) => handle,
        Err(err) => {
            stop_reading.store(true, Ordering::Release);
            kill_and_reap(child);
            return Err(io_error("spawn stdout reader thread", err));
        }
    };

    let stderr = match spawn_reader_thread(
        "machina-git-stderr",
        stderr_pipe,
        total_bytes,
        Arc::clone(&limit_exceeded),
        Arc::clone(&stop_reading),
        max_output_bytes,
    ) {
        Ok(handle) => handle,
        Err(err) => {
            stop_reading.store(true, Ordering::Release);
            kill_and_reap(child);
            drop(stdout.join());
            return Err(io_error("spawn stderr reader thread", err));
        }
    };

    Ok(StreamReaders {
        stdout,
        stderr,
        limit_exceeded,
        stop_reading,
    })
}

fn spawn_reader_thread<R: Read + Send + 'static>(
    name: &'static str,
    mut reader: R,
    total_bytes: Arc<AtomicUsize>,
    limit_exceeded: Arc<AtomicBool>,
    stop_reading: Arc<AtomicBool>,
    max_output_bytes: usize,
) -> io::Result<JoinHandle<io::Result<Vec<u8>>>> {
    thread::Builder::new()
        .name(String::from(name))
        .spawn(move || {
            let mut output = Vec::new();
            let mut buf = [0_u8; READ_BUFFER_BYTES];
            loop {
                let read = match reader.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => n,
                    Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
                    Err(err) => return Err(err),
                };
                if stop_reading.load(Ordering::Acquire) {
                    break;
                }
                let Some(chunk) = buf.get(..read) else {
                    break;
                };
                if !reserve_output_budget(&total_bytes, read, max_output_bytes) {
                    limit_exceeded.store(true, Ordering::Release);
                    stop_reading.store(true, Ordering::Release);
                    break;
                }
                output.extend_from_slice(chunk);
            }
            Ok(output)
        })
}

fn reserve_output_budget(
    total_bytes: &AtomicUsize,
    chunk_len: usize,
    max_output_bytes: usize,
) -> bool {
    total_bytes
        .try_update(Ordering::Relaxed, Ordering::Relaxed, |current| {
            current
                .checked_add(chunk_len)
                .filter(|&next| next <= max_output_bytes)
        })
        .is_ok()
}

fn run_command_bounded(
    cmd: &mut Command,
    command: &str,
    config: &ProcessConfig,
) -> Result<ProcessOutput, InspectionError> {
    if is_cancelled(config) {
        return Err(InspectionError::Cancelled {
            command: String::from(command),
        });
    }

    let started = Instant::now();
    let mut child = cmd
        .spawn()
        .map_err(|err| io_error(&format!("spawn '{command}'"), err))?;
    let readers = spawn_stream_readers(&mut child, config.max_output_bytes)?;

    let status = loop {
        if readers.limit_exceeded.load(Ordering::Acquire) {
            readers.abort_and_join(&mut child);
            return Err(InspectionError::OutputLimitExceeded {
                command: String::from(command),
                limit_bytes: config.max_output_bytes,
            });
        }
        if is_cancelled(config) {
            readers.abort_and_join(&mut child);
            return Err(InspectionError::Cancelled {
                command: String::from(command),
            });
        }
        let elapsed = started.elapsed();
        if elapsed >= config.timeout {
            readers.abort_and_join(&mut child);
            return Err(InspectionError::TimedOut {
                command: String::from(command),
                timeout_ms: timeout_ms(config.timeout),
            });
        }
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                let remaining = config.timeout.saturating_sub(elapsed);
                thread::sleep(remaining.min(POLL_INTERVAL));
            }
            Err(err) => {
                readers.abort_and_join(&mut child);
                return Err(io_error(&format!("wait for '{command}'"), err));
            }
        }
    };

    let (stdout, stderr, exceeded) = readers.finish()?;
    if exceeded {
        return Err(InspectionError::OutputLimitExceeded {
            command: String::from(command),
            limit_bytes: config.max_output_bytes,
        });
    }
    if let Some(exit_code) = status.code() {
        return Ok(ProcessOutput {
            stdout,
            stderr,
            exit_code,
        });
    }

    Err(InspectionError::GitFailed {
        command: String::from(command),
        exit_code: None,
        stderr: sanitize_stderr_excerpt(&stderr),
    })
}

fn kill_and_reap(child: &mut Child) {
    // The child may have exited between `try_wait()` and `kill()`; always reap.
    drop(child.kill());
    drop(child.wait());
}

fn join_reader(
    handle: JoinHandle<io::Result<Vec<u8>>>,
    stream_name: &str,
) -> Result<Vec<u8>, InspectionError> {
    match handle.join() {
        Ok(Ok(bytes)) => Ok(bytes),
        Ok(Err(err)) => Err(io_error(&format!("read subprocess {stream_name}"), err)),
        Err(_) => Err(InspectionError::Io {
            context: format!("join subprocess {stream_name} reader"),
            message: String::from("reader thread terminated unexpectedly"),
        }),
    }
}

fn is_cancelled(config: &ProcessConfig) -> bool {
    config
        .cancellation
        .as_ref()
        .is_some_and(CancellationToken::is_cancelled)
}

fn timeout_ms(timeout: Duration) -> u64 {
    u64::try_from(timeout.as_millis()).unwrap_or(u64::MAX)
}

fn io_error(context: &str, err: io::Error) -> InspectionError {
    InspectionError::Io {
        context: String::from(context),
        message: err.to_string(),
    }
}

fn validate_raw_path(path: &Path) -> Result<(), &'static str> {
    if path.as_os_str().is_empty() {
        return Err("path must not be empty");
    }
    if has_nul_byte(path) {
        return Err("path must not contain NUL bytes");
    }
    if !path.is_absolute() {
        return Err("path must be absolute");
    }
    if path
        .components()
        .any(|component| matches!(component, Component::ParentDir))
    {
        return Err("path must not contain parent-directory traversal");
    }
    Ok(())
}

#[cfg(unix)]
fn has_nul_byte(path: &Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    path.as_os_str().as_bytes().contains(&0)
}

#[cfg(windows)]
fn has_nul_byte(path: &Path) -> bool {
    use std::os::windows::ffi::OsStrExt;
    path.as_os_str().encode_wide().any(|unit| unit == 0)
}

#[cfg(not(any(unix, windows)))]
fn has_nul_byte(path: &Path) -> bool {
    path.to_string_lossy().as_bytes().contains(&0)
}

#[cfg(windows)]
fn validate_executable_file(
    path: &Path,
    _metadata: &std::fs::Metadata,
) -> Result<(), &'static str> {
    let Some(ext) = path.extension() else {
        return Err("executable path on Windows must have an .exe extension");
    };
    if !ext.eq_ignore_ascii_case("exe") {
        return Err("executable path on Windows must end with .exe");
    }
    Ok(())
}

#[cfg(unix)]
fn validate_executable_file(
    _path: &Path,
    metadata: &std::fs::Metadata,
) -> Result<(), &'static str> {
    use std::os::unix::fs::PermissionsExt;
    if metadata.permissions().mode() & 0o111 == 0 {
        return Err("executable file must have execute permission");
    }
    Ok(())
}

#[cfg(not(any(unix, windows)))]
fn validate_executable_file(
    _path: &Path,
    _metadata: &std::fs::Metadata,
) -> Result<(), &'static str> {
    Ok(())
}

#[cfg(windows)]
fn normalize_canonical_path(canonical: PathBuf) -> PathBuf {
    use std::ffi::OsString;
    use std::os::windows::ffi::{OsStrExt, OsStringExt};

    let wide: Vec<u16> = canonical.as_os_str().encode_wide().collect();
    let Some(rest) = strip_ascii_prefix(&wide, br"\\?\") else {
        return canonical;
    };
    if let Some(unc_tail) = strip_ascii_prefix_ignore_case(rest, br"UNC\") {
        let mut out = Vec::with_capacity(unc_tail.len().saturating_add(2));
        out.push(u16::from(b'\\'));
        out.push(u16::from(b'\\'));
        out.extend_from_slice(unc_tail);
        return PathBuf::from(OsString::from_wide(&out));
    }
    if let (Some(&drive), Some(&colon), Some(&sep)) = (rest.first(), rest.get(1), rest.get(2))
        && u8::try_from(drive).is_ok_and(|byte| byte.is_ascii_alphabetic())
        && colon == u16::from(b':')
        && (sep == u16::from(b'\\') || sep == u16::from(b'/'))
    {
        return PathBuf::from(OsString::from_wide(rest));
    }
    canonical
}

#[cfg(windows)]
fn strip_ascii_prefix<'a>(wide: &'a [u16], prefix: &[u8]) -> Option<&'a [u16]> {
    let head = wide.get(..prefix.len())?;
    let matches = head
        .iter()
        .zip(prefix.iter())
        .all(|(&unit, &byte)| unit == u16::from(byte));
    if matches {
        wide.get(prefix.len()..)
    } else {
        None
    }
}

#[cfg(windows)]
fn strip_ascii_prefix_ignore_case<'a>(wide: &'a [u16], prefix: &[u8]) -> Option<&'a [u16]> {
    let head = wide.get(..prefix.len())?;
    let matches = head
        .iter()
        .zip(prefix.iter())
        .all(|(&unit, &byte)| u8::try_from(unit).is_ok_and(|ch| ch.eq_ignore_ascii_case(&byte)));
    if matches {
        wide.get(prefix.len()..)
    } else {
        None
    }
}

#[cfg(not(windows))]
fn normalize_canonical_path(canonical: PathBuf) -> PathBuf {
    canonical
}

fn command_summary(args: &[&OsStr]) -> String {
    let mut out = String::from("git");
    for arg in args {
        let text = arg.to_string_lossy();
        out.push(' ');
        for ch in text.chars() {
            if out.len() >= MAX_COMMAND_SUMMARY_LEN {
                out.push_str("...");
                return out;
            }
            if ch.is_control() {
                out.extend(ch.escape_default());
            } else {
                out.push(ch);
            }
        }
    }
    out
}

fn sanitize_stderr_excerpt(bytes: &[u8]) -> String {
    let slice = bytes.get(..MAX_STDERR_EXCERPT_BYTES).unwrap_or(bytes);
    let text = String::from_utf8_lossy(slice);
    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        if ch.is_control() && ch != '\n' {
            out.extend(ch.escape_default());
        } else {
            out.push(ch);
        }
    }
    if bytes.len() > MAX_STDERR_EXCERPT_BYTES {
        out.push_str("...");
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sleep_command(seconds: u32) -> Command {
        if cfg!(windows) {
            let mut cmd = Command::new("ping.exe");
            // ping waits ~1s between echo requests; N+1 pings sleeps ~N seconds.
            let count = seconds.saturating_add(1).to_string();
            cmd.args(["-n", &count, "127.0.0.1"]);
            cmd
        } else {
            let mut cmd = Command::new("sleep");
            cmd.arg(seconds.to_string());
            cmd
        }
    }

    fn dual_stream_command() -> Command {
        if cfg!(windows) {
            let mut cmd = Command::new("cmd.exe");
            cmd.arg("/C").arg("echo 1234567890 & echo 1234567890 1>&2");
            cmd
        } else {
            let mut cmd = Command::new("sh");
            cmd.arg("-c")
                .arg("printf '1234567890'; printf '1234567890' >&2");
            cmd
        }
    }

    #[test]
    fn run_command_bounded_kills_on_timeout() -> Result<(), Box<dyn std::error::Error>> {
        let mut cmd = sleep_command(5);
        cmd.stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        apply_platform_spawn_flags(&mut cmd);

        let config = ProcessConfig {
            timeout: Duration::from_millis(80),
            max_output_bytes: 1024,
            cancellation: None,
        };
        let started = Instant::now();
        let err = run_command_bounded(&mut cmd, "sleep 5", &config)
            .err()
            .ok_or("expected timeout error")?;

        assert!(matches!(
            err,
            InspectionError::TimedOut { timeout_ms: 80, .. }
        ));
        assert!(started.elapsed() < Duration::from_secs(2));
        Ok(())
    }

    #[test]
    fn run_command_bounded_kills_on_mid_flight_cancellation()
    -> Result<(), Box<dyn std::error::Error>> {
        let token = CancellationToken::new();
        let trigger = token.clone();
        let canceller = thread::spawn(move || {
            thread::sleep(Duration::from_millis(60));
            trigger.cancel();
        });

        let mut cmd = sleep_command(5);
        cmd.stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        apply_platform_spawn_flags(&mut cmd);

        let config = ProcessConfig {
            timeout: Duration::from_secs(5),
            max_output_bytes: 1024,
            cancellation: Some(token),
        };
        let started = Instant::now();
        let err = run_command_bounded(&mut cmd, "sleep 5", &config)
            .err()
            .ok_or("expected cancellation error")?;
        drop(canceller.join());

        assert!(matches!(err, InspectionError::Cancelled { .. }));
        assert!(started.elapsed() < Duration::from_secs(2));
        Ok(())
    }

    #[test]
    fn run_command_bounded_enforces_combined_stdout_stderr_limit()
    -> Result<(), Box<dyn std::error::Error>> {
        let mut cmd = dual_stream_command();
        cmd.stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        apply_platform_spawn_flags(&mut cmd);

        let config = ProcessConfig {
            timeout: Duration::from_secs(5),
            max_output_bytes: 16,
            cancellation: None,
        };
        let err = run_command_bounded(&mut cmd, "dual-stream", &config)
            .err()
            .ok_or("expected output limit exceeded error")?;

        assert!(matches!(
            err,
            InspectionError::OutputLimitExceeded {
                limit_bytes: 16,
                ..
            }
        ));
        Ok(())
    }
}
