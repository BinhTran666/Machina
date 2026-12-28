//! Tests for host-path classification, `git worktree list --porcelain -z` parsing,
//! and read-only repository discovery using a mock `GitRunner`.

use std::collections::VecDeque;
use std::error::Error;
use std::ffi::OsStr;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use machina_worktree::{
    GitRunner, HostKind, InspectionError, ProcessConfig, ProcessOutput, TrustedRoot,
    WorktreeBranch, WorktreeReason, classify_host_path, discover_repository,
    parse_worktree_list_porcelain_z,
};

const OID_A: &str = "1111111111111111111111111111111111111111";
const OID_B: &str = "2222222222222222222222222222222222222222";
const OID_C: &str = "3333333333333333333333333333333333333333";
const OID_SHA256: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const OID_ZERO: &str = "0000000000000000000000000000000000000000";

static COUNTER: AtomicU64 = AtomicU64::new(0);

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(prefix: &str) -> Result<Self, io::Error> {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_nanos());
        let seq = COUNTER.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!(
            "machina-discovery-test-{prefix}-{}-{nanos}-{seq}",
            std::process::id()
        ));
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

struct MockGitRunner {
    responses: Mutex<VecDeque<Result<ProcessOutput, InspectionError>>>,
    recorded_args: Mutex<Vec<Vec<String>>>,
}

impl MockGitRunner {
    fn new(responses: Vec<Result<ProcessOutput, InspectionError>>) -> Self {
        Self {
            responses: Mutex::new(VecDeque::from(responses)),
            recorded_args: Mutex::new(Vec::new()),
        }
    }

    fn recorded(&self) -> Result<Vec<Vec<String>>, Box<dyn Error>> {
        let guard = self
            .recorded_args
            .lock()
            .map_err(|_| "recorded_args mutex poisoned")?;
        Ok(guard.clone())
    }
}

impl GitRunner for MockGitRunner {
    fn run_git(
        &self,
        _cwd: &TrustedRoot,
        args: &[&OsStr],
        _config: &ProcessConfig,
    ) -> Result<ProcessOutput, InspectionError> {
        let rendered: Vec<String> = args
            .iter()
            .map(|arg| arg.to_string_lossy().into_owned())
            .collect();
        if let Ok(mut guard) = self.recorded_args.lock() {
            guard.push(rendered.clone());
        }
        let mut queue = self.responses.lock().map_err(|_| InspectionError::Io {
            context: String::from("mock runner"),
            message: String::from("responses mutex poisoned"),
        })?;
        queue.pop_front().ok_or_else(|| InspectionError::Io {
            context: String::from("mock runner"),
            message: format!("unexpected git invocation: {rendered:?}"),
        })?
    }
}

fn ok_output(stdout: &[u8]) -> Result<ProcessOutput, InspectionError> {
    Ok(ProcessOutput {
        stdout: stdout.to_vec(),
        stderr: Vec::new(),
        exit_code: 0,
    })
}

fn err_output(exit_code: i32, stderr: &[u8]) -> Result<ProcessOutput, InspectionError> {
    Ok(ProcessOutput {
        stdout: Vec::new(),
        stderr: stderr.to_vec(),
        exit_code,
    })
}

fn assert_read_only_commands(recorded: &[Vec<String>]) {
    for args in recorded {
        let first = args.first().map(String::as_str);
        let second = args.get(1).map(String::as_str);
        let allowed = matches!(first, Some("rev-parse"))
            || (first == Some("worktree")
                && second == Some("list")
                && args.iter().any(|a| a == "--porcelain")
                && args.iter().any(|a| a == "-z"));
        assert!(allowed, "unexpected non-read-only git command: {args:?}");
    }
}

fn append_stanza(out: &mut Vec<u8>, path: &[u8], fields: &[&[u8]]) {
    out.extend_from_slice(b"worktree ");
    out.extend_from_slice(path);
    out.push(0);
    for field in fields {
        out.extend_from_slice(field);
        out.push(0);
    }
    out.push(0);
}

#[test]
fn classify_host_path_handles_windows_wsl_and_unix_forms() {
    assert_eq!(
        classify_host_path(br"C:\Users\dev\repo"),
        HostKind::WindowsNative
    );
    assert_eq!(
        classify_host_path(b"C:/Users/dev/repo"),
        HostKind::WindowsNative
    );
    assert_eq!(classify_host_path(b"c:"), HostKind::WindowsNative);
    assert_eq!(
        classify_host_path(br"\\?\C:\Users\dev\repo"),
        HostKind::WindowsNative
    );
    assert_eq!(
        classify_host_path(br"\\?\C:/Users/dev/repo"),
        HostKind::WindowsNative
    );
    assert_eq!(
        classify_host_path(br"\\server\share\repo"),
        HostKind::WindowsNative
    );
    assert_eq!(
        classify_host_path(br"\\?\UNC\server\share\repo"),
        HostKind::WindowsNative
    );
    assert_eq!(
        classify_host_path(br"\\wsl$\Ubuntu\home\dev\repo"),
        HostKind::Wsl {
            distro: Some(String::from("Ubuntu"))
        }
    );
    assert_eq!(
        classify_host_path(br"\\wsl$\Ubuntu"),
        HostKind::Wsl {
            distro: Some(String::from("Ubuntu"))
        }
    );
    assert_eq!(
        classify_host_path(br"\\WSL$\"),
        HostKind::Wsl { distro: None }
    );
    assert_eq!(
        classify_host_path(br"\\wsl.localhost\Ubuntu-24.04\home\dev\repo"),
        HostKind::Wsl {
            distro: Some(String::from("Ubuntu-24.04"))
        }
    );
    assert_eq!(
        classify_host_path(b"//wsl$/Debian/home/dev/repo"),
        HostKind::Wsl {
            distro: Some(String::from("Debian"))
        }
    );
    assert_eq!(
        classify_host_path(b"//wsl.localhost/Fedora/src/app"),
        HostKind::Wsl {
            distro: Some(String::from("Fedora"))
        }
    );
    assert_eq!(
        classify_host_path(br"\\?\UNC\wsl$\Ubuntu\home\dev\repo"),
        HostKind::Wsl {
            distro: Some(String::from("Ubuntu"))
        }
    );
    assert_eq!(
        classify_host_path(br"\\?\UNC\wsl.localhost\Ubuntu\home\dev\repo"),
        HostKind::Wsl {
            distro: Some(String::from("Ubuntu"))
        }
    );
    assert_eq!(
        classify_host_path(br"\\wsl$foo\bar"),
        HostKind::WindowsNative
    );
    assert_eq!(
        classify_host_path(br"\\wsl.localhost.example\share"),
        HostKind::WindowsNative
    );
    assert_eq!(classify_host_path(b"/home/dev/repo"), HostKind::Unix);
    assert_eq!(classify_host_path(b"///home/dev/repo"), HostKind::Unix);
    assert_eq!(classify_host_path(b"relative/repo"), HostKind::current());
}

#[test]
fn parse_porcelain_z_decodes_all_stanza_variants() -> Result<(), Box<dyn Error>> {
    let mut raw = Vec::new();
    append_stanza(
        &mut raw,
        b"/repos/primary",
        &[
            format!("HEAD {OID_A}").as_bytes(),
            b"branch refs/heads/main",
        ],
    );
    append_stanza(
        &mut raw,
        b"/repos/detached",
        &[format!("HEAD {OID_SHA256}").as_bytes(), b"detached"],
    );
    append_stanza(&mut raw, b"/repos/bare.git", &[b"bare"]);
    append_stanza(
        &mut raw,
        b"/repos/locked-bare",
        &[format!("HEAD {OID_B}").as_bytes(), b"detached", b"locked"],
    );
    append_stanza(
        &mut raw,
        b"/repos/locked-reason",
        &[
            format!("HEAD {OID_C}").as_bytes(),
            b"branch refs/heads/release",
            b"locked on removable USB drive",
        ],
    );
    append_stanza(
        &mut raw,
        b"/repos/prunable-bare",
        &[
            format!("HEAD {OID_A}").as_bytes(),
            b"branch refs/heads/old",
            b"prunable",
        ],
    );
    append_stanza(
        &mut raw,
        b"/repos/prunable-reason",
        &[
            format!("HEAD {OID_B}").as_bytes(),
            b"branch refs/heads/gone",
            b"prunable gitdir file points to non-existent location",
        ],
    );
    append_stanza(
        &mut raw,
        b"/repos/unborn",
        &[
            format!("HEAD {OID_ZERO}").as_bytes(),
            b"branch refs/heads/init",
        ],
    );

    let records = parse_worktree_list_porcelain_z(&raw)?;
    assert_eq!(records.len(), 8);

    assert_eq!(records[0].path_bytes, b"/repos/primary");
    assert_eq!(records[0].head_oid.as_deref(), Some(OID_A));
    assert_eq!(records[0].branch_ref.as_deref(), Some("refs/heads/main"));
    assert!(!records[0].detached);
    assert!(!records[0].bare);

    assert_eq!(records[1].head_oid.as_deref(), Some(OID_SHA256));
    assert!(records[1].detached);
    assert_eq!(records[1].branch_ref, None);

    assert!(records[2].bare);
    assert_eq!(records[2].head_oid, None);

    assert_eq!(records[3].locked, Some(WorktreeReason { reason: None }));
    assert_eq!(
        records[4].locked,
        Some(WorktreeReason {
            reason: Some(String::from("on removable USB drive")),
        })
    );
    assert_eq!(records[5].prunable, Some(WorktreeReason { reason: None }));
    assert_eq!(
        records[6].prunable,
        Some(WorktreeReason {
            reason: Some(String::from("gitdir file points to non-existent location")),
        })
    );
    assert_eq!(records[7].head_oid.as_deref(), Some(OID_ZERO));
    assert_eq!(records[7].branch_ref.as_deref(), Some("refs/heads/init"));

    Ok(())
}

#[test]
fn parse_porcelain_z_preserves_special_and_non_utf8_paths() -> Result<(), Box<dyn Error>> {
    let unicode_path = "/tmp/日本語/café worktree ".as_bytes();
    let control_path = b"/tmp/tab\there/new\nline/-weird/--bare";
    let non_utf8_a = b"/tmp/wt-\xff";
    let non_utf8_b = b"/tmp/wt-\xfe";

    let mut raw = Vec::new();
    append_stanza(
        &mut raw,
        unicode_path,
        &[format!("HEAD {OID_A}").as_bytes()],
    );
    append_stanza(
        &mut raw,
        control_path,
        &[format!("HEAD {OID_B}").as_bytes()],
    );
    append_stanza(&mut raw, non_utf8_a, &[format!("HEAD {OID_C}").as_bytes()]);
    append_stanza(&mut raw, non_utf8_b, &[format!("HEAD {OID_A}").as_bytes()]);

    let records = parse_worktree_list_porcelain_z(&raw)?;
    assert_eq!(records.len(), 4);
    assert_eq!(records[0].path_bytes, unicode_path);
    assert_eq!(records[1].path_bytes, control_path);
    assert_eq!(records[2].path_bytes, non_utf8_a);
    assert_eq!(records[3].path_bytes, non_utf8_b);
    assert_ne!(records[2].path_bytes, records[3].path_bytes);

    Ok(())
}

#[test]
fn parse_porcelain_z_rejects_malformed_inputs() {
    let cases: &[(&str, &[u8])] = &[
        ("empty", b""),
        ("single nul", b"\0"),
        ("missing trailing nul", b"worktree /a\0HEAD 1111111111111111111111111111111111111111"),
        (
            "unterminated stanza",
            b"worktree /a\0HEAD 1111111111111111111111111111111111111111\0",
        ),
        (
            "missing worktree header",
            b"HEAD 1111111111111111111111111111111111111111\0\0",
        ),
        ("empty worktree path", b"worktree \0\0"),
        ("unknown keyword", b"worktree /a\0surprise value\0\0"),
        ("invalid hex oid", b"worktree /a\0HEAD not-hex\0\0"),
        ("short hex oid", b"worktree /a\0HEAD 1234abcd\0\0"),
        (
            "duplicate worktree header",
            b"worktree /a\0worktree /b\0\0",
        ),
        (
            "duplicate head",
            b"worktree /a\0HEAD 1111111111111111111111111111111111111111\0HEAD 2222222222222222222222222222222222222222\0\0",
        ),
        (
            "duplicate branch",
            b"worktree /a\0branch refs/heads/a\0branch refs/heads/b\0\0",
        ),
        (
            "duplicate locked",
            b"worktree /a\0locked\0locked reason\0\0",
        ),
        (
            "duplicate prunable",
            b"worktree /a\0prunable\0prunable reason\0\0",
        ),
        (
            "invalid utf8 branch",
            b"worktree /a\0branch refs/heads/\xff\0\0",
        ),
        (
            "double stanza separator",
            b"worktree /a\0\0\0worktree /b\0\0",
        ),
    ];

    for (name, input) in cases {
        let result = parse_worktree_list_porcelain_z(input);
        assert!(
            matches!(result, Err(InspectionError::MalformedOutput { .. })),
            "case '{name}' expected MalformedOutput, got {result:?}"
        );
    }
}

#[test]
fn discover_repository_matches_root_and_nested_subdir_with_same_repo_id()
-> Result<(), Box<dyn Error>> {
    let dir = TempDir::new("nested")?;
    let nested = dir.path().join("src").join("nested");
    fs::create_dir_all(&nested)?;

    let root_query = TrustedRoot::from_path(dir.path().to_path_buf())?;
    let nested_query = TrustedRoot::from_path(nested)?;
    let config = ProcessConfig::default();

    let mut list_out = Vec::new();
    append_stanza(
        &mut list_out,
        b"/repos/primary",
        &[
            format!("HEAD {OID_A}").as_bytes(),
            b"branch refs/heads/main",
        ],
    );
    append_stanza(
        &mut list_out,
        b"/repos/linked",
        &[
            format!("HEAD {OID_ZERO}").as_bytes(),
            b"branch refs/heads/init",
        ],
    );

    let root_runner = MockGitRunner::new(vec![
        ok_output(b"/repos/primary/.git\nfalse\ntrue\n"),
        ok_output(b"/repos/primary\n"),
        ok_output(&list_out),
    ]);
    let root_discovery = discover_repository(&root_runner, &root_query, &config)?;
    assert_read_only_commands(&root_runner.recorded()?);

    let nested_runner = MockGitRunner::new(vec![
        ok_output(b"/repos/primary/.git\r\nfalse\r\ntrue\r\n"),
        ok_output(b"/repos/primary\r\n"),
        ok_output(&list_out),
    ]);
    let nested_discovery = discover_repository(&nested_runner, &nested_query, &config)?;
    assert_read_only_commands(&nested_runner.recorded()?);

    assert_eq!(root_discovery.repository_id, nested_discovery.repository_id);
    assert_eq!(
        root_discovery.matched_worktree_id,
        nested_discovery.matched_worktree_id
    );
    assert_eq!(
        root_discovery.matched_worktree_id.as_ref(),
        Some(&root_discovery.worktrees[0].id)
    );
    assert!(root_discovery.worktrees[0].is_primary);
    assert!(!root_discovery.worktrees[1].is_primary);
    assert_eq!(root_discovery.worktrees[1].branch, WorktreeBranch::Unborn);
    assert_eq!(root_discovery.worktrees[1].head_oid, None);

    Ok(())
}

#[test]
fn discover_repository_distinguishes_not_a_repo_and_bare_repo() -> Result<(), Box<dyn Error>> {
    let dir = TempDir::new("errors")?;
    let query = TrustedRoot::from_path(dir.path().to_path_buf())?;
    let config = ProcessConfig::default();

    let not_repo_runner = MockGitRunner::new(vec![err_output(
        128,
        b"fatal: not a git repository (or any of the parent directories): .git\n",
    )]);
    let not_repo_err = discover_repository(&not_repo_runner, &query, &config);
    assert!(matches!(
        not_repo_err,
        Err(InspectionError::NotARepository { .. })
    ));
    assert_read_only_commands(&not_repo_runner.recorded()?);

    let bare_runner = MockGitRunner::new(vec![ok_output(b"/repos/bare.git\ntrue\nfalse\n")]);
    let bare_err = discover_repository(&bare_runner, &query, &config);
    assert!(matches!(
        bare_err,
        Err(InspectionError::BareRepository { .. })
    ));
    assert_read_only_commands(&bare_runner.recorded()?);

    let failed_runner = MockGitRunner::new(vec![err_output(128, b"fatal: permission denied\n")]);
    let failed_err = discover_repository(&failed_runner, &query, &config);
    assert!(matches!(
        failed_err,
        Err(InspectionError::GitFailed {
            exit_code: Some(128),
            ..
        })
    ));

    Ok(())
}

#[test]
fn discover_repository_handles_duplicate_leaf_names_and_branch_like_paths()
-> Result<(), Box<dyn Error>> {
    let dir = TempDir::new("identity")?;
    let query = TrustedRoot::from_path(dir.path().to_path_buf())?;
    let config = ProcessConfig::default();

    let mut list_out = Vec::new();
    append_stanza(
        &mut list_out,
        b"/repos/group-a/app",
        &[
            format!("HEAD {OID_A}").as_bytes(),
            b"branch refs/heads/feature/login",
        ],
    );
    append_stanza(
        &mut list_out,
        b"/repos/group-b/app",
        &[
            format!("HEAD {OID_B}").as_bytes(),
            b"branch refs/heads/main",
        ],
    );
    append_stanza(
        &mut list_out,
        b"/repos/feature/login",
        &[
            format!("HEAD {OID_C}").as_bytes(),
            b"branch refs/heads/other",
        ],
    );

    let dup_runner = MockGitRunner::new(vec![
        ok_output(b"/repos/group-a/app/.git\nfalse\ntrue\n"),
        ok_output(b"/repos/group-b/app\n"),
        ok_output(&list_out),
    ]);
    let dup_discovery = discover_repository(&dup_runner, &query, &config)?;
    assert_read_only_commands(&dup_runner.recorded()?);

    assert_eq!(dup_discovery.worktrees[0].name, "app");
    assert_eq!(dup_discovery.worktrees[1].name, "app");
    assert_ne!(dup_discovery.worktrees[0].id, dup_discovery.worktrees[1].id);
    assert_eq!(
        dup_discovery.matched_worktree_id.as_ref(),
        Some(&dup_discovery.worktrees[1].id)
    );

    let branch_path_runner = MockGitRunner::new(vec![
        ok_output(b"/repos/group-a/app/.git\nfalse\ntrue\n"),
        ok_output(b"/repos/feature/login\n"),
        ok_output(&list_out),
    ]);
    let branch_discovery = discover_repository(&branch_path_runner, &query, &config)?;
    assert_read_only_commands(&branch_path_runner.recorded()?);

    assert_eq!(
        branch_discovery.matched_worktree_id.as_ref(),
        Some(&branch_discovery.worktrees[2].id)
    );

    Ok(())
}

#[test]
fn discover_repository_keeps_colliding_lossy_paths_distinct() -> Result<(), Box<dyn Error>> {
    let dir = TempDir::new("lossy")?;
    let query = TrustedRoot::from_path(dir.path().to_path_buf())?;
    let config = ProcessConfig::default();

    let mut list_out = Vec::new();
    append_stanza(
        &mut list_out,
        b"/repos/wt-\xff",
        &[format!("HEAD {OID_A}").as_bytes(), b"branch refs/heads/one"],
    );
    append_stanza(
        &mut list_out,
        b"/repos/wt-\xfe",
        &[format!("HEAD {OID_B}").as_bytes(), b"branch refs/heads/two"],
    );

    let runner = MockGitRunner::new(vec![
        ok_output(b"/repos/wt-\xff/.git\nfalse\ntrue\n"),
        ok_output(b"/repos/wt-\xfe\n"),
        ok_output(&list_out),
    ]);
    let discovery = discover_repository(&runner, &query, &config)?;
    assert_read_only_commands(&runner.recorded()?);

    assert_eq!(
        discovery.worktrees[0].path.display(),
        discovery.worktrees[1].path.display()
    );
    assert_ne!(discovery.worktrees[0].id, discovery.worktrees[1].id);
    assert_eq!(
        discovery.matched_worktree_id.as_ref(),
        Some(&discovery.worktrees[1].id)
    );

    Ok(())
}

#[test]
fn discover_repository_handles_gitdir_and_windows_path_variants() -> Result<(), Box<dyn Error>> {
    let dir = TempDir::new("variants")?;
    let query = TrustedRoot::from_path(dir.path().to_path_buf())?;
    let config = ProcessConfig::default();

    let mut list_out = Vec::new();
    append_stanza(
        &mut list_out,
        b"C:/synthetic-repo/main",
        &[
            format!("HEAD {OID_A}").as_bytes(),
            b"branch refs/heads/main",
        ],
    );
    append_stanza(
        &mut list_out,
        b"C:/synthetic-repo/linked",
        &[
            format!("HEAD {OID_B}").as_bytes(),
            b"branch refs/heads/feature",
        ],
    );

    let gitdir_runner = MockGitRunner::new(vec![
        ok_output(b"C:/synthetic-repo/main/.git\nfalse\nfalse\n"),
        ok_output(&list_out),
    ]);
    let gitdir_discovery = discover_repository(&gitdir_runner, &query, &config)?;
    assert_read_only_commands(&gitdir_runner.recorded()?);
    assert_eq!(gitdir_discovery.matched_worktree_id, None);
    assert_eq!(gitdir_discovery.worktrees.len(), 2);

    let win_variant_runner = MockGitRunner::new(vec![
        ok_output(b"C:/synthetic-repo/main/.git\r\nfalse\r\ntrue\r\n"),
        ok_output(br"\\?\c:\synthetic-repo\linked\"),
        ok_output(&list_out),
    ]);
    let win_discovery = discover_repository(&win_variant_runner, &query, &config)?;
    assert_read_only_commands(&win_variant_runner.recorded()?);
    assert_eq!(
        win_discovery.matched_worktree_id.as_ref(),
        Some(&win_discovery.worktrees[1].id)
    );

    let malformed_runner = MockGitRunner::new(vec![ok_output(b"C:/repo/.git\nmaybe\ntrue\n")]);
    let malformed_err = discover_repository(&malformed_runner, &query, &config);
    assert!(matches!(
        malformed_err,
        Err(InspectionError::MalformedOutput { .. })
    ));

    Ok(())
}

#[test]
fn discover_repository_preserves_embedded_newlines_in_paths() -> Result<(), Box<dyn Error>> {
    let dir = TempDir::new("embedded-nl")?;
    let query = TrustedRoot::from_path(dir.path().to_path_buf())?;
    let config = ProcessConfig::default();

    let mut list_out = Vec::new();
    append_stanza(
        &mut list_out,
        b"/tmp/repo\nline",
        &[
            format!("HEAD {OID_A}").as_bytes(),
            b"branch refs/heads/main",
        ],
    );

    let runner = MockGitRunner::new(vec![
        ok_output(b"/tmp/repo\nline/.git\nfalse\ntrue\n"),
        ok_output(b"/tmp/repo\nline\n"),
        ok_output(&list_out),
    ]);
    let discovery = discover_repository(&runner, &query, &config)?;
    assert_read_only_commands(&runner.recorded()?);
    assert_eq!(
        discovery.common_git_dir.raw_bytes(),
        b"/tmp/repo\nline/.git"
    );
    assert_eq!(
        discovery.matched_worktree_id.as_ref(),
        Some(&discovery.worktrees[0].id)
    );

    let too_few_runner = MockGitRunner::new(vec![ok_output(b"false\ntrue\n")]);
    assert!(matches!(
        discover_repository(&too_few_runner, &query, &config),
        Err(InspectionError::MalformedOutput { .. })
    ));

    let empty_common_runner = MockGitRunner::new(vec![ok_output(b"\nfalse\ntrue\n")]);
    assert!(matches!(
        discover_repository(&empty_common_runner, &query, &config),
        Err(InspectionError::MalformedOutput { .. })
    ));

    let empty_toplevel_runner = MockGitRunner::new(vec![
        ok_output(b"/tmp/repo/.git\nfalse\ntrue\n"),
        ok_output(b"\r\n"),
    ]);
    assert!(matches!(
        discover_repository(&empty_toplevel_runner, &query, &config),
        Err(InspectionError::MalformedOutput { .. })
    ));

    Ok(())
}
