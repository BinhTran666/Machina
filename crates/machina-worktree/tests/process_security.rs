//! Security and robustness integration tests for `machina_worktree::process`.

use std::ffi::{OsStr, OsString};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use machina_worktree::{
    CancellationToken, GitRunner, InspectionError, ProcessConfig, SafeGitRunner,
    TrustedGitExecutable, TrustedRoot,
};

type TestResult<T = ()> = Result<T, Box<dyn std::error::Error>>;

static NEXT_TEMP_ID: AtomicU64 = AtomicU64::new(0);

const STRIPPED_ENV_VARS: &[&str] = &[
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

const EXPECTED_SAFETY_CONFIGS: &[&str] = &[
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
];

const PROBE_SOURCE: &str = r#"
use std::env;
use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::Path;
use std::thread;
use std::time::Duration;

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    let mode = args
        .iter()
        .position(|a| a == "--mode")
        .and_then(|i| args.get(i + 1))
        .map(String::as_str)
        .unwrap_or("marker");

    let arg_value = |flag: &str| -> Option<String> {
        args.iter()
            .position(|a| a == flag)
            .and_then(|i| args.get(i + 1))
            .cloned()
    };

    match mode {
        "dump" => {
            for arg in &args {
                let _ = writeln!(io::stdout(), "ARG:{arg}");
            }
            for (k, v) in env::vars() {
                if k.starts_with("GIT_") || k == "PAGER" || k == "EDITOR" || k == "VISUAL" || k == "SSH_ASKPASS" || k == "GCM_INTERACTIVE" {
                    let _ = writeln!(io::stdout(), "ENV:{k}={v}");
                }
            }
            let _ = writeln!(io::stderr(), "probe-stderr-128");
            let code = arg_value("--exit-code")
                .and_then(|s| s.parse::<i32>().ok())
                .unwrap_or(0);
            std::process::exit(code);
        }
        "sleep-marker" => {
            let ms = arg_value("--sleep-ms")
                .and_then(|s| s.parse::<u64>().ok())
                .unwrap_or(600);
            thread::sleep(Duration::from_millis(ms));
            if let Some(marker) = arg_value("--marker") {
                let _ = fs::write(Path::new(&marker), b"completed");
            }
        }
        "overflow" => {
            let _ = io::stdout().write_all(b"0123456789");
            let _ = io::stdout().flush();
            let _ = io::stderr().write_all(b"abcdefghij");
            let _ = io::stderr().flush();
            thread::sleep(Duration::from_millis(600));
            if let Some(marker) = arg_value("--marker") {
                let _ = fs::write(Path::new(&marker), b"completed");
            }
        }
        _ => {
            if let Some(marker) = arg_value("--marker") {
                if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(Path::new(&marker)) {
                    let _ = writeln!(file, "invoked");
                }
            }
        }
    }
}
"#;

const SENTINEL_SOURCE: &str = r#"
use std::env;
use std::fs::OpenOptions;
use std::io::Write;
use std::path::Path;

fn main() {
    let marker = Path::new(env!("SENTINEL_MARKER_PATH"));
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(marker) {
        let _ = writeln!(file, "sentinel-executed");
    }
}
"#;

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(label: &str) -> TestResult<Self> {
        let seq = NEXT_TEMP_ID.fetch_add(1, Ordering::Relaxed);
        let pid = std::process::id();
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or(Duration::ZERO)
            .as_nanos();
        let path = std::env::temp_dir().join(format!("machina-wt-{label}-{pid}-{seq}-{stamp}"));
        fs::create_dir_all(&path)?;
        Ok(Self { path })
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        drop(fs::remove_dir_all(&self.path));
    }
}

fn compile_rust_helper(
    dir: &Path,
    name: &str,
    source: &str,
    envs: &[(&str, &OsStr)],
) -> TestResult<PathBuf> {
    let src_path = dir.join(format!("{name}.rs"));
    let exe_name = if cfg!(windows) {
        format!("{name}.exe")
    } else {
        String::from(name)
    };
    let bin_path = dir.join(exe_name);
    fs::write(&src_path, source)?;

    let rustc = std::env::var_os("RUSTC").unwrap_or_else(|| OsString::from("rustc"));
    let mut cmd = Command::new(rustc);
    cmd.arg("--edition=2024")
        .arg(&src_path)
        .arg("-o")
        .arg(&bin_path);
    for (key, value) in envs {
        cmd.env(key, value);
    }
    let output = cmd.output()?;
    if !output.status.success() {
        return Err(format!(
            "rustc failed compiling {name}: {}",
            String::from_utf8_lossy(&output.stderr)
        )
        .into());
    }
    Ok(bin_path)
}

fn run_setup_git(repo: &Path, args: &[&str]) -> TestResult {
    let git = TrustedGitExecutable::discover_from_env()?;
    let output = Command::new(git.as_path())
        .current_dir(repo)
        .args(["-c", "gc.auto=0", "-c", "maintenance.auto=false"])
        .args(args)
        .output()?;
    if !output.status.success() {
        return Err(format!(
            "setup git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&output.stderr)
        )
        .into());
    }
    Ok(())
}

fn create_committed_repo(dir: &Path) -> TestResult {
    fs::create_dir_all(dir)?;
    run_setup_git(dir, &["init", "-b", "main"])?;
    run_setup_git(dir, &["config", "user.name", "Test User"])?;
    run_setup_git(dir, &["config", "user.email", "test@example.com"])?;
    run_setup_git(dir, &["config", "core.autocrlf", "false"])?;
    fs::write(dir.join("hello.txt"), b"hello world\n")?;
    run_setup_git(dir, &["add", "hello.txt"])?;
    run_setup_git(dir, &["commit", "-m", "initial commit"])?;
    Ok(())
}

fn git_config_path(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

#[cfg(unix)]
fn path_with_nul() -> PathBuf {
    use std::os::unix::ffi::OsStringExt;
    PathBuf::from(OsString::from_vec(b"/tmp/foo\0bar".to_vec()))
}

#[cfg(windows)]
fn path_with_nul() -> PathBuf {
    use std::os::windows::ffi::OsStringExt;
    let wide: Vec<u16> = "C:\\tmp\\foo\0bar".encode_utf16().collect();
    PathBuf::from(OsString::from_wide(&wide))
}

#[test]
fn untrusted_executable_rejects_invalid_paths() -> TestResult {
    let temp = TempDir::new("exec-reject")?;

    assert!(matches!(
        TrustedGitExecutable::from_path(PathBuf::new()),
        Err(InspectionError::UntrustedExecutable { .. })
    ));
    assert!(matches!(
        TrustedGitExecutable::from_path(path_with_nul()),
        Err(InspectionError::UntrustedExecutable { .. })
    ));
    assert!(matches!(
        TrustedGitExecutable::from_path(PathBuf::from("git")),
        Err(InspectionError::UntrustedExecutable { .. })
    ));
    let traversal = temp.path().join("..").join(
        temp.path()
            .file_name()
            .ok_or("temp dir must have leaf name")?,
    );
    assert!(matches!(
        TrustedGitExecutable::from_path(traversal),
        Err(InspectionError::UntrustedExecutable { .. })
    ));
    assert!(matches!(
        TrustedGitExecutable::from_path(temp.path().join("missing-git.exe")),
        Err(InspectionError::MissingGitExecutable { .. })
    ));
    assert!(matches!(
        TrustedGitExecutable::from_path(temp.path().to_path_buf()),
        Err(InspectionError::UntrustedExecutable { .. })
    ));

    #[cfg(windows)]
    for ext in ["cmd", "bat", "ps1", "vbs"] {
        let script = temp.path().join(format!("fake-git.{ext}"));
        fs::write(&script, b"@echo off\r\n")?;
        assert!(
            matches!(
                TrustedGitExecutable::from_path(script),
                Err(InspectionError::UntrustedExecutable { .. })
            ),
            "expected .{ext} to be rejected on Windows"
        );
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let non_exec = temp.path().join("git-non-exec");
        fs::write(&non_exec, b"#!/bin/sh\n")?;
        let mut perms = fs::metadata(&non_exec)?.permissions();
        perms.set_mode(0o644);
        fs::set_permissions(&non_exec, perms)?;
        assert!(matches!(
            TrustedGitExecutable::from_path(non_exec),
            Err(InspectionError::UntrustedExecutable { .. })
        ));
    }

    Ok(())
}

#[test]
fn untrusted_root_rejects_invalid_paths_and_normalizes_valid_dir() -> TestResult {
    let temp = TempDir::new("root-reject")?;
    let file_path = temp.path().join("file.txt");
    fs::write(&file_path, b"not a dir")?;

    assert!(matches!(
        TrustedRoot::from_path(PathBuf::new()),
        Err(InspectionError::UntrustedRoot { .. })
    ));
    assert!(matches!(
        TrustedRoot::from_path(path_with_nul()),
        Err(InspectionError::UntrustedRoot { .. })
    ));
    assert!(matches!(
        TrustedRoot::from_path(PathBuf::from("relative/dir")),
        Err(InspectionError::UntrustedRoot { .. })
    ));
    let traversal = temp.path().join("..").join(
        temp.path()
            .file_name()
            .ok_or("temp dir must have leaf name")?,
    );
    assert!(matches!(
        TrustedRoot::from_path(traversal),
        Err(InspectionError::UntrustedRoot { .. })
    ));
    assert!(matches!(
        TrustedRoot::from_path(temp.path().join("does-not-exist")),
        Err(InspectionError::UntrustedRoot { .. })
    ));
    assert!(matches!(
        TrustedRoot::from_path(file_path),
        Err(InspectionError::UntrustedRoot { .. })
    ));

    let valid = TrustedRoot::from_path(temp.path().to_path_buf())?;
    assert!(valid.as_path().is_dir());
    if cfg!(windows) {
        let display = valid.as_path().to_string_lossy();
        assert!(
            !display.starts_with(r"\\?\"),
            "expected verbatim prefix to be normalized, got {display}"
        );
    }
    Ok(())
}

#[test]
fn discover_from_env_runs_real_git_version() -> TestResult {
    let temp = TempDir::new("git-version")?;
    let git = TrustedGitExecutable::discover_from_env()?;
    let root = TrustedRoot::from_path(temp.path().to_path_buf())?;
    let runner = SafeGitRunner::new(git);

    let output = runner.run_git(&root, &[OsStr::new("--version")], &ProcessConfig::default())?;
    assert_eq!(output.exit_code, 0);
    assert!(
        output.stdout.starts_with(b"git version "),
        "unexpected stdout: {:?}",
        String::from_utf8_lossy(&output.stdout)
    );
    Ok(())
}

#[test]
fn run_git_reports_repository_disappeared_when_root_removed() -> TestResult {
    let temp = TempDir::new("disappeared")?;
    let repo_dir = temp.path().join("repo");
    fs::create_dir_all(&repo_dir)?;
    let root = TrustedRoot::from_path(repo_dir.clone())?;
    fs::remove_dir_all(&repo_dir)?;

    let git = TrustedGitExecutable::discover_from_env()?;
    let runner = SafeGitRunner::new(git);
    let err = runner
        .run_git(&root, &[OsStr::new("--version")], &ProcessConfig::default())
        .err()
        .ok_or("expected RepositoryDisappeared error")?;

    assert!(matches!(err, InspectionError::RepositoryDisappeared { .. }));
    Ok(())
}

#[test]
fn run_git_pre_cancelled_does_not_spawn_executable() -> TestResult {
    let temp = TempDir::new("pre-cancel")?;
    let probe = compile_rust_helper(temp.path(), "probe", PROBE_SOURCE, &[])?;
    let marker = temp.path().join("spawned.marker");

    let token = CancellationToken::new();
    token.cancel();
    let config = ProcessConfig {
        cancellation: Some(token),
        ..ProcessConfig::default()
    };

    let runner = SafeGitRunner::new(TrustedGitExecutable::from_path(probe)?);
    let root = TrustedRoot::from_path(temp.path().to_path_buf())?;
    let err = runner
        .run_git(
            &root,
            &[
                OsStr::new("--mode"),
                OsStr::new("marker"),
                OsStr::new("--marker"),
                marker.as_os_str(),
            ],
            &config,
        )
        .err()
        .ok_or("expected Cancelled error")?;

    assert!(matches!(err, InspectionError::Cancelled { .. }));
    assert!(!marker.exists(), "pre-cancelled run must not spawn process");
    Ok(())
}

#[test]
fn run_git_strips_inherited_env_injects_safety_flags_and_returns_nonzero_exit() -> TestResult {
    // Re-exec this exact test in a child process carrying poisoned GIT_* / editor / pager env
    // vars so we verify env stripping without mutating process env (unsafe in Rust 2024).
    const CHILD_FLAG: &str = "MACHINA_WT_ENV_POISON_ACTIVE";
    if std::env::var_os(CHILD_FLAG).is_none() {
        let current_exe = std::env::current_exe()?;
        let mut cmd = Command::new(current_exe);
        cmd.arg("--exact")
            .arg("run_git_strips_inherited_env_injects_safety_flags_and_returns_nonzero_exit")
            .arg("--nocapture")
            .env(CHILD_FLAG, "1");
        for var in STRIPPED_ENV_VARS {
            cmd.env(var, "poisoned-value");
        }
        let status = cmd.status()?;
        assert!(
            status.success(),
            "poisoned child test process failed: {status}"
        );
        return Ok(());
    }

    let temp = TempDir::new("env-and-args")?;
    let probe = compile_rust_helper(temp.path(), "probe", PROBE_SOURCE, &[])?;
    let runner = SafeGitRunner::new(TrustedGitExecutable::from_path(probe)?);
    let root = TrustedRoot::from_path(temp.path().to_path_buf())?;

    let output = runner.run_git(
        &root,
        &[
            OsStr::new("--mode"),
            OsStr::new("dump"),
            OsStr::new("--exit-code"),
            OsStr::new("128"),
        ],
        &ProcessConfig::default(),
    )?;

    assert_eq!(output.exit_code, 128);
    assert!(
        String::from_utf8_lossy(&output.stderr).contains("probe-stderr-128"),
        "expected stderr capture"
    );

    let stdout = String::from_utf8(output.stdout)?;
    let args: Vec<&str> = stdout
        .lines()
        .filter_map(|line| line.strip_prefix("ARG:"))
        .collect();
    let envs: Vec<&str> = stdout
        .lines()
        .filter_map(|line| line.strip_prefix("ENV:"))
        .collect();

    assert_eq!(args.first().copied(), Some("--no-optional-locks"));
    for cfg_entry in EXPECTED_SAFETY_CONFIGS {
        let pair_found = args
            .windows(2)
            .any(|window| window[0] == "-c" && window[1] == *cfg_entry);
        assert!(
            pair_found,
            "missing safety config arg '-c {cfg_entry}' in {args:?}"
        );
    }
    assert!(
        !args.iter().any(|arg| arg.contains("safe.directory")),
        "safe.directory override must never be injected: {args:?}"
    );

    let mode_pos = args
        .iter()
        .position(|arg| *arg == "--mode")
        .ok_or("caller --mode arg missing")?;
    let last_safety_pos = args
        .iter()
        .rposition(|arg| *arg == "filter.lfs.process=")
        .ok_or("last safety arg missing")?;
    assert!(
        last_safety_pos < mode_pos,
        "safety args must precede caller args"
    );

    for var in STRIPPED_ENV_VARS {
        let prefix = format!("{var}=");
        assert!(
            !envs.iter().any(|entry| entry.starts_with(&prefix)),
            "expected inherited env var {var} to be stripped, found in {envs:?}"
        );
    }

    let expected_global = if cfg!(windows) {
        "GIT_CONFIG_GLOBAL=NUL"
    } else {
        "GIT_CONFIG_GLOBAL=/dev/null"
    };
    for expected in [
        "GIT_TERMINAL_PROMPT=0",
        "GIT_OPTIONAL_LOCKS=0",
        "GCM_INTERACTIVE=never",
        "GIT_CONFIG_NOSYSTEM=1",
        expected_global,
    ] {
        assert!(
            envs.contains(&expected),
            "missing hardened env var '{expected}' in {envs:?}"
        );
    }

    Ok(())
}

fn configure_sentinel_repo(repo_dir: &Path, hooks_dir: &Path, sentinel: &Path) -> TestResult {
    let sentinel_cfg = git_config_path(sentinel);
    for hook in [
        "pre-commit",
        "post-checkout",
        "post-merge",
        "fsmonitor-watchman",
    ] {
        let hook_path = hooks_dir.join(hook);
        fs::copy(sentinel, &hook_path)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perms = fs::metadata(&hook_path)?.permissions();
            perms.set_mode(0o755);
            fs::set_permissions(&hook_path, perms)?;
        }
    }

    fs::write(
        repo_dir.join(".gitattributes"),
        b"*.txt diff=sentinel filter=lfs\n",
    )?;
    run_setup_git(repo_dir, &["add", ".gitattributes"])?;
    run_setup_git(repo_dir, &["commit", "-m", "add gitattributes"])?;

    let hooks_cfg = git_config_path(hooks_dir);
    let configs = [
        ("core.fsmonitor", sentinel_cfg.as_str()),
        ("core.pager", sentinel_cfg.as_str()),
        ("core.editor", sentinel_cfg.as_str()),
        ("core.sshCommand", sentinel_cfg.as_str()),
        ("core.askPass", sentinel_cfg.as_str()),
        ("core.hooksPath", hooks_cfg.as_str()),
        ("credential.helper", sentinel_cfg.as_str()),
        ("diff.external", sentinel_cfg.as_str()),
        ("diff.sentinel.textconv", sentinel_cfg.as_str()),
        ("filter.lfs.smudge", sentinel_cfg.as_str()),
        ("filter.lfs.clean", sentinel_cfg.as_str()),
        ("filter.lfs.process", sentinel_cfg.as_str()),
    ];
    for (key, value) in configs {
        run_setup_git(repo_dir, &["config", key, value])?;
    }
    Ok(())
}

#[test]
fn run_git_never_executes_local_repo_helper_sentinels() -> TestResult {
    let temp = TempDir::new("sentinel")?;
    let repo_dir = temp.path().join("repo");
    let hooks_dir = temp.path().join("hooks");
    let sentinel_dir = temp.path().join("bin");
    fs::create_dir_all(&hooks_dir)?;
    fs::create_dir_all(&sentinel_dir)?;
    create_committed_repo(&repo_dir)?;

    let marker = temp.path().join("sentinel.triggered");
    let sentinel = compile_rust_helper(
        &sentinel_dir,
        "sentinel",
        SENTINEL_SOURCE,
        &[("SENTINEL_MARKER_PATH", marker.as_os_str())],
    )?;
    configure_sentinel_repo(&repo_dir, &hooks_dir, &sentinel)?;

    // Modify tracked file so `status` and `diff` exercise diff/filter/fsmonitor paths.
    fs::write(repo_dir.join("hello.txt"), b"hello modified\n")?;

    let git = TrustedGitExecutable::discover_from_env()?;
    let runner = SafeGitRunner::new(git);
    let root = TrustedRoot::from_path(repo_dir)?;
    let config = ProcessConfig::default();

    let status_out = runner.run_git(
        &root,
        &[
            OsStr::new("status"),
            OsStr::new("--porcelain=v2"),
            OsStr::new("--branch"),
            OsStr::new("-z"),
        ],
        &config,
    )?;
    assert_eq!(
        status_out.exit_code,
        0,
        "git status failed: {}",
        String::from_utf8_lossy(&status_out.stderr)
    );

    let wt_out = runner.run_git(
        &root,
        &[
            OsStr::new("worktree"),
            OsStr::new("list"),
            OsStr::new("--porcelain"),
            OsStr::new("-z"),
        ],
        &config,
    )?;
    assert_eq!(
        wt_out.exit_code,
        0,
        "git worktree list failed: {}",
        String::from_utf8_lossy(&wt_out.stderr)
    );

    let diff_out = runner.run_git(&root, &[OsStr::new("diff")], &config)?;
    let diff_stderr = String::from_utf8_lossy(&diff_out.stderr);
    // Git reports `cannot spawn` on Windows and `cannot run` on Unix when `diff.external=` is blank.
    assert!(
        diff_out.exit_code == 0
            || (diff_out.exit_code == 128
                && (diff_stderr.contains("cannot spawn")
                    || diff_stderr.contains("cannot run")
                    || diff_stderr.contains("external diff died"))),
        "unexpected git diff result (exit {}): {diff_stderr}",
        diff_out.exit_code
    );
    assert!(
        !diff_stderr.contains("sentinel"),
        "git diff stderr must not reference sentinel path: {diff_stderr}"
    );

    assert!(
        !marker.exists(),
        "local repo helper sentinel MUST NOT have been executed"
    );
    Ok(())
}

#[test]
fn run_git_status_does_not_write_optional_index_or_mutate_repo() -> TestResult {
    let temp = TempDir::new("immutability")?;
    let repo_dir = temp.path().join("repo");
    create_committed_repo(&repo_dir)?;

    let tracked = repo_dir.join("hello.txt");
    let index_path = repo_dir.join(".git").join("index");
    let config_path = repo_dir.join(".git").join("config");
    let head_path = repo_dir.join(".git").join("HEAD");

    let before_tracked_bytes = fs::read(&tracked)?;
    let before_tracked_mtime = fs::metadata(&tracked)?.modified()?;
    let before_index_bytes = fs::read(&index_path)?;
    let before_index_mtime = fs::metadata(&index_path)?.modified()?;
    let before_config_bytes = fs::read(&config_path)?;
    let before_head_bytes = fs::read(&head_path)?;

    // Touch mtime with identical contents so an unlocked `git status` would refresh `.git/index`.
    thread::sleep(Duration::from_millis(50));
    fs::write(&tracked, &before_tracked_bytes)?;
    let after_touch_mtime = fs::metadata(&tracked)?.modified()?;
    assert!(
        after_touch_mtime > before_tracked_mtime,
        "expected tracked file mtime to advance"
    );

    let git = TrustedGitExecutable::discover_from_env()?;
    let runner = SafeGitRunner::new(git);
    let root = TrustedRoot::from_path(repo_dir)?;

    let out = runner.run_git(
        &root,
        &[
            OsStr::new("status"),
            OsStr::new("--porcelain=v2"),
            OsStr::new("--branch"),
            OsStr::new("-z"),
        ],
        &ProcessConfig::default(),
    )?;
    assert_eq!(out.exit_code, 0);

    assert_eq!(fs::read(&tracked)?, before_tracked_bytes);
    assert_eq!(fs::read(&index_path)?, before_index_bytes);
    assert_eq!(fs::metadata(&index_path)?.modified()?, before_index_mtime);
    assert_eq!(fs::read(&config_path)?, before_config_bytes);
    assert_eq!(fs::read(&head_path)?, before_head_bytes);
    Ok(())
}

#[test]
fn run_git_enforces_output_limit_against_real_git() -> TestResult {
    let temp = TempDir::new("real-output-limit")?;
    let repo_dir = temp.path().join("repo");
    create_committed_repo(&repo_dir)?;
    for idx in 0..10 {
        fs::write(
            repo_dir.join(format!("tracked-file-{idx:02}.txt")),
            b"data\n",
        )?;
    }
    run_setup_git(&repo_dir, &["add", "."])?;
    run_setup_git(&repo_dir, &["commit", "-m", "add tracked files"])?;

    let git = TrustedGitExecutable::discover_from_env()?;
    let runner = SafeGitRunner::new(git);
    let root = TrustedRoot::from_path(repo_dir)?;
    let config = ProcessConfig {
        max_output_bytes: 16,
        ..ProcessConfig::default()
    };

    let err = runner
        .run_git(&root, &[OsStr::new("ls-files")], &config)
        .err()
        .ok_or("expected OutputLimitExceeded error")?;

    assert!(matches!(
        err,
        InspectionError::OutputLimitExceeded {
            limit_bytes: 16,
            ..
        }
    ));
    Ok(())
}

fn assert_timeout_aborts(runner: &SafeGitRunner, root: &TrustedRoot, marker: &Path) -> TestResult {
    let config = ProcessConfig {
        timeout: Duration::from_millis(80),
        max_output_bytes: 1024,
        cancellation: None,
    };
    let started = Instant::now();
    let err = runner
        .run_git(
            root,
            &[
                OsStr::new("--mode"),
                OsStr::new("sleep-marker"),
                OsStr::new("--sleep-ms"),
                OsStr::new("1000"),
                OsStr::new("--marker"),
                marker.as_os_str(),
            ],
            &config,
        )
        .err()
        .ok_or("expected TimedOut error")?;
    assert!(matches!(
        err,
        InspectionError::TimedOut { timeout_ms: 80, .. }
    ));
    assert!(
        started.elapsed() < Duration::from_millis(900),
        "timeout took {:?}",
        started.elapsed()
    );
    Ok(())
}

fn assert_mid_flight_cancel_aborts(
    runner: &SafeGitRunner,
    root: &TrustedRoot,
    marker: &Path,
) -> TestResult {
    let token = CancellationToken::new();
    let trigger = token.clone();
    let canceller = thread::spawn(move || {
        thread::sleep(Duration::from_millis(60));
        trigger.cancel();
    });
    let config = ProcessConfig {
        timeout: Duration::from_secs(5),
        max_output_bytes: 1024,
        cancellation: Some(token),
    };
    let started = Instant::now();
    let err = runner
        .run_git(
            root,
            &[
                OsStr::new("--mode"),
                OsStr::new("sleep-marker"),
                OsStr::new("--sleep-ms"),
                OsStr::new("1000"),
                OsStr::new("--marker"),
                marker.as_os_str(),
            ],
            &config,
        )
        .err()
        .ok_or("expected Cancelled error")?;
    drop(canceller.join());
    assert!(matches!(err, InspectionError::Cancelled { .. }));
    assert!(
        started.elapsed() < Duration::from_millis(900),
        "cancellation took {:?}",
        started.elapsed()
    );
    Ok(())
}

fn assert_overflow_aborts(runner: &SafeGitRunner, root: &TrustedRoot, marker: &Path) -> TestResult {
    let config = ProcessConfig {
        timeout: Duration::from_secs(5),
        max_output_bytes: 16,
        cancellation: None,
    };
    let err = runner
        .run_git(
            root,
            &[
                OsStr::new("--mode"),
                OsStr::new("overflow"),
                OsStr::new("--marker"),
                marker.as_os_str(),
            ],
            &config,
        )
        .err()
        .ok_or("expected OutputLimitExceeded error")?;
    assert!(matches!(
        err,
        InspectionError::OutputLimitExceeded {
            limit_bytes: 16,
            ..
        }
    ));
    Ok(())
}

#[test]
fn run_git_kills_and_reaps_child_on_timeout_cancel_and_overflow() -> TestResult {
    let temp = TempDir::new("abort-paths")?;
    let probe = compile_rust_helper(temp.path(), "probe", PROBE_SOURCE, &[])?;
    let runner = SafeGitRunner::new(TrustedGitExecutable::from_path(probe)?);
    let root = TrustedRoot::from_path(temp.path().to_path_buf())?;

    // Warm up the freshly compiled helper once so OS antivirus scanning of the new binary
    // does not skew timeout/cancellation latency assertions on Windows.
    let warmup = runner.run_git(
        &root,
        &[OsStr::new("--mode"), OsStr::new("marker")],
        &ProcessConfig::default(),
    )?;
    assert_eq!(warmup.exit_code, 0);

    let timeout_marker = temp.path().join("timeout.done");
    let cancel_marker = temp.path().join("cancel.done");
    let overflow_marker = temp.path().join("overflow.done");

    assert_timeout_aborts(&runner, &root, &timeout_marker)?;
    assert_mid_flight_cancel_aborts(&runner, &root, &cancel_marker)?;
    assert_overflow_aborts(&runner, &root, &overflow_marker)?;

    // Confirm none of the killed children survived long enough to write their completion marker.
    thread::sleep(Duration::from_millis(1200));
    assert!(!timeout_marker.exists(), "timed-out child survived kill");
    assert!(!cancel_marker.exists(), "cancelled child survived kill");
    assert!(!overflow_marker.exists(), "overflowing child survived kill");
    Ok(())
}
