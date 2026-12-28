//! Real-Git integration tests covering Issue #12 acceptance criteria AC1 through AC5.

use std::collections::BTreeMap;
use std::error::Error;
use std::ffi::OsStr;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use machina_worktree::{
    ChangeKind, ConflictKind, GitRunner, HeadStatus, HostKind, InspectionError, ProcessConfig,
    ProcessOutput, ResponseGuard, StatusEntry, StatusEntryKind, TrustedRoot, UpstreamStatus,
    WorktreeBranch, WorktreeInspector,
};

static COUNTER: AtomicU64 = AtomicU64::new(0);

struct TempFixture {
    root: PathBuf,
}

impl TempFixture {
    fn new(prefix: &str) -> Result<Self, io::Error> {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_nanos());
        let seq = COUNTER.fetch_add(1, Ordering::Relaxed);
        let root = std::env::temp_dir().join(format!(
            "machina-wt-it-{prefix}-{}-{nanos}-{seq}",
            std::process::id()
        ));
        fs::create_dir_all(&root)?;
        Ok(Self { root })
    }

    fn path(&self) -> &Path {
        &self.root
    }
}

impl Drop for TempFixture {
    fn drop(&mut self) {
        drop(fs::remove_dir_all(&self.root));
    }
}

fn run_git(cwd: &Path, args: &[&str]) -> Result<Vec<u8>, Box<dyn Error>> {
    let output = Command::new("git")
        .current_dir(cwd)
        .args([
            "-c",
            "core.autocrlf=false",
            "-c",
            "commit.gpgsign=false",
            "-c",
            "gc.auto=0",
            "-c",
            "maintenance.auto=false",
            "-c",
            "user.name=Machina Test",
            "-c",
            "user.email=test@example.invalid",
        ])
        .args(args)
        .output()?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("git {args:?} failed with {}: {stderr}", output.status).into());
    }
    Ok(output.stdout)
}

fn write_file(path: &Path, content: impl AsRef<[u8]>) -> Result<(), Box<dyn Error>> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::write(path, content)?;
    Ok(())
}

fn path_arg(path: &Path) -> Result<&str, Box<dyn Error>> {
    path.to_str()
        .ok_or_else(|| "test path is not valid UTF-8".into())
}

fn init_basic_repo(dir: &Path) -> Result<(), Box<dyn Error>> {
    fs::create_dir_all(dir)?;
    run_git(dir, &["init", "-b", "main"])?;
    write_file(&dir.join("shared.txt"), "base line\n")?;
    run_git(dir, &["add", "shared.txt"])?;
    run_git(dir, &["commit", "-m", "initial commit"])?;
    Ok(())
}

fn find_entry<'a>(
    entries: &'a [StatusEntry],
    path_bytes: &[u8],
) -> Result<&'a StatusEntry, Box<dyn Error>> {
    entries
        .iter()
        .find(|entry| entry.path.raw_bytes() == path_bytes)
        .ok_or_else(|| {
            format!(
                "missing status entry for '{}'",
                String::from_utf8_lossy(path_bytes)
            )
            .into()
        })
}

fn collect_tree_bytes(root: &Path) -> Result<BTreeMap<String, Vec<u8>>, Box<dyn Error>> {
    let mut snapshot = BTreeMap::new();
    collect_tree_recursive(root, root, &mut snapshot)?;
    Ok(snapshot)
}

fn collect_tree_recursive(
    base: &Path,
    current: &Path,
    out: &mut BTreeMap<String, Vec<u8>>,
) -> Result<(), Box<dyn Error>> {
    for item in fs::read_dir(current)? {
        let entry = item?;
        let path = entry.path();
        let file_type = entry.file_type()?;
        if file_type.is_dir() {
            collect_tree_recursive(base, &path, out)?;
        } else if file_type.is_file() {
            let rel = path.strip_prefix(base)?.to_string_lossy().into_owned();
            out.insert(rel, fs::read(&path)?);
        }
    }
    Ok(())
}

struct FailingMockRunner {
    error: InspectionError,
}

impl GitRunner for FailingMockRunner {
    fn run_git(
        &self,
        _cwd: &TrustedRoot,
        _args: &[&OsStr],
        _config: &ProcessConfig,
    ) -> Result<ProcessOutput, InspectionError> {
        Err(self.error.clone())
    }
}

#[test]
fn ac1_root_and_nested_subdir_share_identity() -> Result<(), Box<dyn Error>> {
    let fixture = TempFixture::new("ac1-subdir")?;
    let repo = fixture.path().join("repo");
    init_basic_repo(&repo)?;
    let nested = repo.join("a").join("b").join("c");
    fs::create_dir_all(&nested)?;

    let repo_root = TrustedRoot::from_path(repo)?;
    let nested_root = TrustedRoot::from_path(nested)?;
    let inspector = WorktreeInspector::with_system_git(ProcessConfig::default())?;
    let mut guard = ResponseGuard::new();

    let root_req = guard.next_request(HostKind::current(), repo_root.host_path().clone(), None);
    let root_discovery = inspector.discover_repository(root_req, &repo_root)?.value;

    let sub_req = guard.next_request(HostKind::current(), nested_root.host_path().clone(), None);
    let sub_discovery = inspector.discover_repository(sub_req, &nested_root)?.value;

    assert_eq!(root_discovery.repository_id, sub_discovery.repository_id);
    assert_eq!(
        root_discovery.matched_worktree_id,
        sub_discovery.matched_worktree_id
    );
    assert!(root_discovery.matched_worktree_id.is_some());
    assert_eq!(root_discovery.worktrees.len(), 1);
    assert!(root_discovery.worktrees[0].is_primary);
    Ok(())
}

#[test]
fn ac1_worktree_variants_primary_attached_detached_locked_missing_prunable()
-> Result<(), Box<dyn Error>> {
    let fixture = TempFixture::new("ac1-variants")?;
    let primary = fixture.path().join("primary");
    let attached = fixture.path().join("attached");
    let detached = fixture.path().join("detached");
    let locked = fixture.path().join("locked");
    let missing = fixture.path().join("missing");
    init_basic_repo(&primary)?;

    run_git(
        &primary,
        &[
            "worktree",
            "add",
            "-b",
            "feature/linked",
            path_arg(&attached)?,
        ],
    )?;
    run_git(
        &primary,
        &["worktree", "add", "--detach", path_arg(&detached)?],
    )?;
    run_git(
        &primary,
        &[
            "worktree",
            "add",
            "-b",
            "feature/locked",
            path_arg(&locked)?,
        ],
    )?;
    run_git(
        &primary,
        &[
            "worktree",
            "lock",
            "--reason",
            "on removable drive",
            path_arg(&locked)?,
        ],
    )?;
    run_git(
        &primary,
        &[
            "worktree",
            "add",
            "-b",
            "feature/missing",
            path_arg(&missing)?,
        ],
    )?;
    fs::remove_dir_all(&missing)?;

    let before_list = run_git(&primary, &["worktree", "list", "--porcelain", "-z"])?;

    let primary_root = TrustedRoot::from_path(primary.clone())?;
    let inspector = WorktreeInspector::with_system_git(ProcessConfig::default())?;
    let mut guard = ResponseGuard::new();
    let req = guard.next_request(HostKind::current(), primary_root.host_path().clone(), None);
    let discovery = inspector.discover_repository(req, &primary_root)?.value;

    assert_eq!(discovery.worktrees.len(), 5);
    assert!(discovery.worktrees[0].is_primary);
    assert_eq!(
        discovery.worktrees[0].branch,
        WorktreeBranch::Attached(String::from("refs/heads/main"))
    );

    let attached_wt = discovery
        .worktrees
        .iter()
        .find(|wt| wt.name == "attached")
        .ok_or("missing attached worktree")?;
    assert_eq!(
        attached_wt.branch,
        WorktreeBranch::Attached(String::from("refs/heads/feature/linked"))
    );
    assert!(!attached_wt.missing);

    let detached_wt = discovery
        .worktrees
        .iter()
        .find(|wt| wt.name == "detached")
        .ok_or("missing detached worktree")?;
    assert_eq!(detached_wt.branch, WorktreeBranch::Detached);
    assert!(detached_wt.head_oid.is_some());

    let locked_wt = discovery
        .worktrees
        .iter()
        .find(|wt| wt.name == "locked")
        .ok_or("missing locked worktree")?;
    assert_eq!(
        locked_wt.locked.as_ref().and_then(|l| l.reason.as_deref()),
        Some("on removable drive")
    );

    let missing_wt = discovery
        .worktrees
        .iter()
        .find(|wt| wt.name == "missing")
        .ok_or("missing prunable worktree")?;
    assert!(missing_wt.missing);
    assert!(missing_wt.prunable.is_some());

    // Inspection must never prune or repair the missing worktree entry.
    let after_list = run_git(&primary, &["worktree", "list", "--porcelain", "-z"])?;
    assert_eq!(before_list, after_list);
    Ok(())
}

#[test]
fn ac1_bare_and_non_repo_errors_preserve_request_identity() -> Result<(), Box<dyn Error>> {
    let fixture = TempFixture::new("ac1-errors")?;
    let bare = fixture.path().join("bare.git");
    let plain = fixture.path().join("not-a-repo");
    fs::create_dir_all(&bare)?;
    fs::create_dir_all(&plain)?;
    run_git(&bare, &["init", "--bare"])?;

    let bare_root = TrustedRoot::from_path(bare)?;
    let plain_root = TrustedRoot::from_path(plain)?;
    let inspector = WorktreeInspector::with_system_git(ProcessConfig::default())?;
    let mut guard = ResponseGuard::new();

    let bare_req = guard.next_request(HostKind::current(), bare_root.host_path().clone(), None);
    let bare_err = inspector
        .discover_repository(bare_req.clone(), &bare_root)
        .err()
        .ok_or("expected BareRepository error")?;
    assert_eq!(bare_err.request, bare_req);
    assert!(matches!(
        bare_err.error,
        InspectionError::BareRepository { .. }
    ));

    let plain_req = guard.next_request(HostKind::current(), plain_root.host_path().clone(), None);
    let plain_err = inspector
        .discover_repository(plain_req.clone(), &plain_root)
        .err()
        .ok_or("expected NotARepository error")?;
    assert_eq!(plain_err.request, plain_req);
    assert!(matches!(
        plain_err.error,
        InspectionError::NotARepository { .. }
    ));
    Ok(())
}

#[test]
fn ac1_duplicate_leaf_names_and_branch_like_paths_never_redirect() -> Result<(), Box<dyn Error>> {
    let fixture = TempFixture::new("ac1-collision")?;
    let alpha = fixture.path().join("alpha").join("shared-leaf");
    let beta = fixture.path().join("beta").join("shared-leaf");
    let branch_named = fixture.path().join("feature").join("main");
    init_basic_repo(&alpha)?;
    fs::create_dir_all(fixture.path().join("beta"))?;
    fs::create_dir_all(fixture.path().join("feature"))?;

    run_git(
        &alpha,
        &["worktree", "add", "-b", "feature/beta", path_arg(&beta)?],
    )?;
    run_git(
        &alpha,
        &[
            "worktree",
            "add",
            "-b",
            "feature/other-branch",
            path_arg(&branch_named)?,
        ],
    )?;

    let alpha_root = TrustedRoot::from_path(alpha)?;
    let beta_root = TrustedRoot::from_path(beta)?;
    let branch_named_root = TrustedRoot::from_path(branch_named)?;
    let inspector = WorktreeInspector::with_system_git(ProcessConfig::default())?;
    let mut guard = ResponseGuard::new();

    let alpha_disc = inspector
        .discover_repository(
            guard.next_request(HostKind::current(), alpha_root.host_path().clone(), None),
            &alpha_root,
        )?
        .value;
    let beta_disc = inspector
        .discover_repository(
            guard.next_request(HostKind::current(), beta_root.host_path().clone(), None),
            &beta_root,
        )?
        .value;
    let named_disc = inspector
        .discover_repository(
            guard.next_request(
                HostKind::current(),
                branch_named_root.host_path().clone(),
                None,
            ),
            &branch_named_root,
        )?
        .value;

    assert_eq!(alpha_disc.repository_id, beta_disc.repository_id);
    assert_ne!(
        alpha_disc.matched_worktree_id,
        beta_disc.matched_worktree_id
    );
    assert_ne!(
        alpha_disc.matched_worktree_id,
        named_disc.matched_worktree_id
    );

    let beta_id = beta_disc
        .matched_worktree_id
        .ok_or("beta should match a worktree")?;
    let beta_wt = beta_disc
        .worktrees
        .iter()
        .find(|wt| wt.id == beta_id)
        .ok_or("beta entry missing")?;
    assert_eq!(beta_wt.name, "shared-leaf");
    assert_eq!(
        beta_wt.branch,
        WorktreeBranch::Attached(String::from("refs/heads/feature/beta"))
    );

    let named_id = named_disc
        .matched_worktree_id
        .ok_or("branch-named worktree should match")?;
    let named_wt = named_disc
        .worktrees
        .iter()
        .find(|wt| wt.id == named_id)
        .ok_or("branch-named entry missing")?;
    assert_eq!(named_wt.name, "main");
    assert_eq!(
        named_wt.branch,
        WorktreeBranch::Attached(String::from("refs/heads/feature/other-branch"))
    );
    Ok(())
}

#[test]
fn ac2_upstream_ahead_behind_absent_and_clean() -> Result<(), Box<dyn Error>> {
    let fixture = TempFixture::new("ac2-upstream")?;
    let remote = fixture.path().join("remote.git");
    let primary = fixture.path().join("primary");
    let peer = fixture.path().join("peer");
    fs::create_dir_all(&remote)?;
    run_git(&remote, &["init", "--bare", "-b", "main"])?;

    init_basic_repo(&primary)?;
    run_git(&primary, &["remote", "add", "origin", path_arg(&remote)?])?;
    run_git(&primary, &["push", "-u", "origin", "main"])?;

    let primary_root = TrustedRoot::from_path(primary.clone())?;
    let inspector = WorktreeInspector::with_system_git(ProcessConfig::default())?;
    let mut guard = ResponseGuard::new();

    // Clean worktree with upstream 0/0.
    let clean_status = inspector
        .inspect_snapshot(
            guard.next_request(HostKind::current(), primary_root.host_path().clone(), None),
            &primary_root,
        )?
        .value
        .status;
    assert!(clean_status.is_clean());
    assert!(clean_status.entries.is_empty());
    assert_eq!(
        clean_status.upstream,
        Some(UpstreamStatus {
            name: String::from("origin/main"),
            ahead: 0,
            behind: 0,
        })
    );

    // Push 1 commit from a local peer clone (zero network) and create 2 local commits.
    run_git(
        fixture.path(),
        &["clone", path_arg(&remote)?, path_arg(&peer)?],
    )?;
    write_file(&peer.join("remote-only.txt"), "from peer\n")?;
    run_git(&peer, &["add", "remote-only.txt"])?;
    run_git(&peer, &["commit", "-m", "remote commit"])?;
    run_git(&peer, &["push", "origin", "main"])?;

    write_file(&primary.join("local-1.txt"), "one\n")?;
    run_git(&primary, &["add", "local-1.txt"])?;
    run_git(&primary, &["commit", "-m", "local 1"])?;
    write_file(&primary.join("local-2.txt"), "two\n")?;
    run_git(&primary, &["add", "local-2.txt"])?;
    run_git(&primary, &["commit", "-m", "local 2"])?;
    run_git(&primary, &["fetch", "origin"])?;

    let diverged = inspector
        .inspect_snapshot(
            guard.next_request(HostKind::current(), primary_root.host_path().clone(), None),
            &primary_root,
        )?
        .value
        .status;
    assert!(diverged.is_clean());
    assert_eq!(
        diverged.upstream,
        Some(UpstreamStatus {
            name: String::from("origin/main"),
            ahead: 2,
            behind: 1,
        })
    );

    // Local branch with no upstream tracking.
    run_git(&primary, &["checkout", "-b", "no-upstream"])?;
    let no_up = inspector
        .inspect_snapshot(
            guard.next_request(HostKind::current(), primary_root.host_path().clone(), None),
            &primary_root,
        )?
        .value
        .status;
    assert_eq!(no_up.upstream, None);
    assert!(matches!(
        no_up.head,
        HeadStatus::Attached { ref branch, .. } if branch == "no-upstream"
    ));
    Ok(())
}

#[test]
fn ac2_unborn_head_with_staged_and_untracked() -> Result<(), Box<dyn Error>> {
    let fixture = TempFixture::new("ac2-unborn")?;
    let repo = fixture.path().join("unborn");
    fs::create_dir_all(&repo)?;
    run_git(&repo, &["init", "-b", "main"])?;
    write_file(&repo.join("staged.txt"), "staged\n")?;
    run_git(&repo, &["add", "staged.txt"])?;
    write_file(&repo.join("untracked.txt"), "untracked\n")?;

    let root = TrustedRoot::from_path(repo)?;
    let inspector = WorktreeInspector::with_system_git(ProcessConfig::default())?;
    let mut guard = ResponseGuard::new();
    let status = inspector
        .inspect_snapshot(
            guard.next_request(HostKind::current(), root.host_path().clone(), None),
            &root,
        )?
        .value
        .status;

    assert_eq!(
        status.head,
        HeadStatus::Unborn {
            branch: Some(String::from("main"))
        }
    );
    assert_eq!(status.entries.len(), 2);
    assert_eq!(
        find_entry(&status.entries, b"staged.txt")?.kind,
        StatusEntryKind::Tracked {
            staged: Some(ChangeKind::Added),
            unstaged: None,
        }
    );
    assert_eq!(
        find_entry(&status.entries, b"untracked.txt")?.kind,
        StatusEntryKind::Untracked
    );
    Ok(())
}

fn setup_change_matrix(repo: &Path) -> Result<(), Box<dyn Error>> {
    fs::create_dir_all(repo)?;
    run_git(repo, &["init", "-b", "main"])?;
    write_file(&repo.join("staged-mod.txt"), "base-sm\n")?;
    write_file(&repo.join("unstaged-mod.txt"), "base-um\n")?;
    write_file(&repo.join("both-mm.txt"), "base-mm\n")?;
    write_file(&repo.join("both-md.txt"), "base-md\n")?;
    write_file(&repo.join("staged-del.txt"), "base-sd\n")?;
    write_file(&repo.join("unstaged-del.txt"), "base-ud\n")?;
    write_file(
        &repo.join("old-rename.txt"),
        "unique rename payload alpha beta gamma delta 0123456789\n",
    )?;
    write_file(
        &repo.join("old-rm.txt"),
        "unique rename-modify payload epsilon zeta eta theta 9876543210\n",
    )?;
    run_git(repo, &["add", "."])?;
    run_git(repo, &["commit", "-m", "matrix base"])?;

    write_file(&repo.join("staged-mod.txt"), "staged-sm\n")?;
    run_git(repo, &["add", "staged-mod.txt"])?;
    write_file(&repo.join("unstaged-mod.txt"), "unstaged-um\n")?;

    write_file(&repo.join("both-mm.txt"), "staged-mm\n")?;
    run_git(repo, &["add", "both-mm.txt"])?;
    write_file(&repo.join("both-mm.txt"), "unstaged-mm\n")?;

    write_file(&repo.join("both-am.txt"), "staged-am\n")?;
    run_git(repo, &["add", "both-am.txt"])?;
    write_file(&repo.join("both-am.txt"), "unstaged-am\n")?;

    write_file(&repo.join("both-md.txt"), "staged-md\n")?;
    run_git(repo, &["add", "both-md.txt"])?;
    fs::remove_file(repo.join("both-md.txt"))?;

    write_file(&repo.join("untracked.txt"), "hello untracked\n")?;
    run_git(repo, &["rm", "staged-del.txt"])?;
    fs::remove_file(repo.join("unstaged-del.txt"))?;

    run_git(repo, &["mv", "old-rename.txt", "new-rename.txt"])?;
    run_git(repo, &["mv", "old-rm.txt", "new-rm.txt"])?;
    write_file(
        &repo.join("new-rm.txt"),
        "unique rename-modify payload epsilon zeta eta theta 9876543210\nunstaged edit\n",
    )?;
    Ok(())
}

#[test]
fn ac2_full_change_matrix_and_merge_conflict() -> Result<(), Box<dyn Error>> {
    let fixture = TempFixture::new("ac2-matrix")?;
    let repo = fixture.path().join("matrix");
    setup_change_matrix(&repo)?;

    let root = TrustedRoot::from_path(repo.clone())?;
    let inspector = WorktreeInspector::with_system_git(ProcessConfig::default())?;
    let mut guard = ResponseGuard::new();
    let status = inspector
        .inspect_snapshot(
            guard.next_request(HostKind::current(), root.host_path().clone(), None),
            &root,
        )?
        .value
        .status;

    assert_eq!(status.entries.len(), 10);
    assert_eq!(
        find_entry(&status.entries, b"staged-mod.txt")?.kind,
        StatusEntryKind::Tracked {
            staged: Some(ChangeKind::Modified),
            unstaged: None,
        }
    );
    assert_eq!(
        find_entry(&status.entries, b"unstaged-mod.txt")?.kind,
        StatusEntryKind::Tracked {
            staged: None,
            unstaged: Some(ChangeKind::Modified),
        }
    );
    assert_eq!(
        find_entry(&status.entries, b"both-mm.txt")?.kind,
        StatusEntryKind::Tracked {
            staged: Some(ChangeKind::Modified),
            unstaged: Some(ChangeKind::Modified),
        }
    );
    assert_eq!(
        find_entry(&status.entries, b"both-am.txt")?.kind,
        StatusEntryKind::Tracked {
            staged: Some(ChangeKind::Added),
            unstaged: Some(ChangeKind::Modified),
        }
    );
    assert_eq!(
        find_entry(&status.entries, b"both-md.txt")?.kind,
        StatusEntryKind::Tracked {
            staged: Some(ChangeKind::Modified),
            unstaged: Some(ChangeKind::Deleted),
        }
    );
    assert_eq!(
        find_entry(&status.entries, b"untracked.txt")?.kind,
        StatusEntryKind::Untracked
    );
    assert_eq!(
        find_entry(&status.entries, b"staged-del.txt")?.kind,
        StatusEntryKind::Tracked {
            staged: Some(ChangeKind::Deleted),
            unstaged: None,
        }
    );
    assert_eq!(
        find_entry(&status.entries, b"unstaged-del.txt")?.kind,
        StatusEntryKind::Tracked {
            staged: None,
            unstaged: Some(ChangeKind::Deleted),
        }
    );
    let renamed = find_entry(&status.entries, b"new-rename.txt")?;
    assert_eq!(
        renamed.kind,
        StatusEntryKind::Tracked {
            staged: Some(ChangeKind::Renamed),
            unstaged: None,
        }
    );
    assert_eq!(
        renamed
            .original_path
            .as_ref()
            .map(machina_worktree::RepoRelativePath::raw_bytes),
        Some(b"old-rename.txt".as_slice())
    );
    let renamed_mod = find_entry(&status.entries, b"new-rm.txt")?;
    assert_eq!(
        renamed_mod.kind,
        StatusEntryKind::Tracked {
            staged: Some(ChangeKind::Renamed),
            unstaged: Some(ChangeKind::Modified),
        }
    );
    assert_eq!(
        renamed_mod
            .original_path
            .as_ref()
            .map(machina_worktree::RepoRelativePath::raw_bytes),
        Some(b"old-rm.txt".as_slice())
    );
    Ok(())
}

#[test]
fn ac2_real_merge_conflict() -> Result<(), Box<dyn Error>> {
    let fixture = TempFixture::new("ac2-conflict")?;
    let conflict_repo = fixture.path().join("conflict");
    init_basic_repo(&conflict_repo)?;
    run_git(&conflict_repo, &["checkout", "-b", "side"])?;
    write_file(&conflict_repo.join("shared.txt"), "side change\n")?;
    run_git(&conflict_repo, &["add", "shared.txt"])?;
    run_git(&conflict_repo, &["commit", "-m", "side edit"])?;
    run_git(&conflict_repo, &["checkout", "main"])?;
    write_file(&conflict_repo.join("shared.txt"), "main change\n")?;
    run_git(&conflict_repo, &["add", "shared.txt"])?;
    run_git(&conflict_repo, &["commit", "-m", "main edit"])?;
    let merge_output = Command::new("git")
        .current_dir(&conflict_repo)
        .args([
            "-c",
            "core.autocrlf=false",
            "-c",
            "commit.gpgsign=false",
            "-c",
            "user.name=Machina Test",
            "-c",
            "user.email=test@example.invalid",
            "merge",
            "--no-commit",
            "side",
        ])
        .output()?;
    let merge_stdout = String::from_utf8_lossy(&merge_output.stdout);
    let merge_stderr = String::from_utf8_lossy(&merge_output.stderr);
    assert_eq!(
        merge_output.status.code(),
        Some(1),
        "expected merge conflict exit code 1 (stdout: {merge_stdout}; stderr: {merge_stderr})"
    );
    assert!(
        merge_stdout.contains("CONFLICT") || merge_stderr.contains("CONFLICT"),
        "expected CONFLICT in git merge output (stdout: {merge_stdout}; stderr: {merge_stderr})"
    );

    let inspector = WorktreeInspector::with_system_git(ProcessConfig::default())?;
    let mut guard = ResponseGuard::new();
    let conflict_root = TrustedRoot::from_path(conflict_repo)?;
    let conflict_status = inspector
        .inspect_snapshot(
            guard.next_request(HostKind::current(), conflict_root.host_path().clone(), None),
            &conflict_root,
        )?
        .value
        .status;
    assert_eq!(conflict_status.conflicted_entries().len(), 1);
    assert_eq!(
        find_entry(&conflict_status.entries, b"shared.txt")?.kind,
        StatusEntryKind::Conflicted {
            conflict: ConflictKind::BothModified,
        }
    );
    Ok(())
}

#[test]
fn ac3_special_filenames_spaces_unicode_and_leading_hyphens() -> Result<(), Box<dyn Error>> {
    let fixture = TempFixture::new("ac3-names")?;
    let repo = fixture.path().join("special");
    init_basic_repo(&repo)?;

    let paths = [
        "dir with spaces/file name.txt",
        "café/日本語.txt",
        "-dash.txt",
        "--flag.txt",
    ];
    for rel in paths {
        write_file(&repo.join(rel), format!("content for {rel}\n"))?;
    }
    run_git(&repo, &["add", "--", "."])?;

    let root = TrustedRoot::from_path(repo)?;
    let inspector = WorktreeInspector::with_system_git(ProcessConfig::default())?;
    let mut guard = ResponseGuard::new();
    let status = inspector
        .inspect_snapshot(
            guard.next_request(HostKind::current(), root.host_path().clone(), None),
            &root,
        )?
        .value
        .status;

    assert_eq!(status.entries.len(), paths.len());
    for rel in paths {
        assert_eq!(
            find_entry(&status.entries, rel.as_bytes())?.kind,
            StatusEntryKind::Tracked {
                staged: Some(ChangeKind::Added),
                unstaged: None,
            }
        );
    }
    Ok(())
}

#[cfg(unix)]
#[test]
fn ac3_unix_filenames_with_tabs_and_newlines() -> Result<(), Box<dyn Error>> {
    let fixture = TempFixture::new("ac3-unix-ctl")?;
    let repo = fixture.path().join("ctl");
    init_basic_repo(&repo)?;

    let names = ["tab\tfile.txt", "line\nfile.txt"];
    for rel in names {
        write_file(&repo.join(rel), "ctl\n")?;
    }
    run_git(&repo, &["add", "--", "."])?;

    let root = TrustedRoot::from_path(repo)?;
    let inspector = WorktreeInspector::with_system_git(ProcessConfig::default())?;
    let mut guard = ResponseGuard::new();
    let status = inspector
        .inspect_snapshot(
            guard.next_request(HostKind::current(), root.host_path().clone(), None),
            &root,
        )?
        .value
        .status;

    assert_eq!(status.entries.len(), names.len());
    for rel in names {
        let entry = find_entry(&status.entries, rel.as_bytes())?;
        assert_eq!(
            entry.kind,
            StatusEntryKind::Tracked {
                staged: Some(ChangeKind::Added),
                unstaged: None,
            }
        );
        assert!(!entry.path.sanitized_display().contains('\t'));
        assert!(!entry.path.sanitized_display().contains('\n'));
    }
    Ok(())
}

#[test]
fn ac4_inspection_is_byte_for_byte_read_only() -> Result<(), Box<dyn Error>> {
    let fixture = TempFixture::new("ac4-immut")?;
    let repo = fixture.path().join("repo");
    init_basic_repo(&repo)?;
    write_file(&repo.join("shared.txt"), "unstaged edit\n")?;
    write_file(&repo.join("extra.txt"), "untracked\n")?;

    let git_dir = repo.join(".git");
    let before_work = collect_tree_bytes(&repo)?;
    let before_index = fs::read(git_dir.join("index"))?;
    let before_head = fs::read(git_dir.join("HEAD"))?;
    let before_config = fs::read(git_dir.join("config"))?;
    let before_refs = collect_tree_bytes(&git_dir.join("refs"))?;
    let before_wt_list = run_git(&repo, &["worktree", "list", "--porcelain", "-z"])?;

    let root = TrustedRoot::from_path(repo.clone())?;
    let inspector = WorktreeInspector::with_system_git(ProcessConfig::default())?;
    let mut guard = ResponseGuard::new();
    let snapshot = inspector
        .inspect_snapshot(
            guard.next_request(HostKind::current(), root.host_path().clone(), None),
            &root,
        )?
        .value;
    assert_eq!(snapshot.status.entries.len(), 2);

    let after_work = collect_tree_bytes(&repo)?;
    assert_eq!(before_work, after_work);
    assert_eq!(before_index, fs::read(git_dir.join("index"))?);
    assert_eq!(before_head, fs::read(git_dir.join("HEAD"))?);
    assert_eq!(before_config, fs::read(git_dir.join("config"))?);
    assert_eq!(before_refs, collect_tree_bytes(&git_dir.join("refs"))?);
    assert_eq!(
        before_wt_list,
        run_git(&repo, &["worktree", "list", "--porcelain", "-z"])?
    );
    Ok(())
}

#[test]
fn ac4_configured_helper_sentinels_never_execute() -> Result<(), Box<dyn Error>> {
    let fixture = TempFixture::new("ac4-sentinels")?;
    let repo = fixture.path().join("repo");
    let hooks_dir = fixture.path().join("hooks");
    let marker = fixture.path().join("sentinel-ran.marker");
    init_basic_repo(&repo)?;
    fs::create_dir_all(&hooks_dir)?;

    let marker_posix = path_arg(&marker)?.replace('\\', "/");
    let sentinel = fixture.path().join("sentinel.sh");
    let script = format!("#!/bin/sh\nprintf 'ran\\n' > '{marker_posix}'\nexit 0\n");
    write_file(&sentinel, &script)?;
    write_file(&hooks_dir.join("fsmonitor-watchman"), &script)?;
    write_file(&hooks_dir.join("post-checkout"), &script)?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&sentinel, fs::Permissions::from_mode(0o755))?;
        fs::set_permissions(
            hooks_dir.join("fsmonitor-watchman"),
            fs::Permissions::from_mode(0o755),
        )?;
        fs::set_permissions(
            hooks_dir.join("post-checkout"),
            fs::Permissions::from_mode(0o755),
        )?;
    }

    let sentinel_posix = path_arg(&sentinel)?.replace('\\', "/");
    let hooks_posix = path_arg(&hooks_dir)?.replace('\\', "/");
    let helper_cmd = format!("sh '{sentinel_posix}'");
    run_git(&repo, &["config", "core.fsmonitor", &helper_cmd])?;
    run_git(&repo, &["config", "core.pager", &helper_cmd])?;
    run_git(&repo, &["config", "diff.external", &helper_cmd])?;
    run_git(&repo, &["config", "credential.helper", &helper_cmd])?;
    run_git(&repo, &["config", "core.hooksPath", &hooks_posix])?;

    let root = TrustedRoot::from_path(repo)?;
    let inspector = WorktreeInspector::with_system_git(ProcessConfig::default())?;
    let mut guard = ResponseGuard::new();
    let snapshot = inspector
        .inspect_snapshot(
            guard.next_request(HostKind::current(), root.host_path().clone(), None),
            &root,
        )?
        .value;
    assert!(snapshot.status.is_clean());
    assert!(
        !marker.exists(),
        "configured Git helper sentinel unexpectedly executed"
    );
    Ok(())
}

#[test]
fn ac4_errors_preserve_request_identity_and_never_return_clean() -> Result<(), Box<dyn Error>> {
    let fixture = TempFixture::new("ac4-err-id")?;
    let repo = fixture.path().join("repo");
    fs::create_dir_all(&repo)?;
    let root = TrustedRoot::from_path(repo)?;
    let mut guard = ResponseGuard::new();

    let disappeared_inspector = WorktreeInspector::new(
        FailingMockRunner {
            error: InspectionError::RepositoryDisappeared {
                path: root.host_path().clone(),
            },
        },
        ProcessConfig::default(),
    );
    let req1 = guard.next_request(HostKind::current(), root.host_path().clone(), None);
    let fail1 = disappeared_inspector
        .inspect_snapshot(req1.clone(), &root)
        .err()
        .ok_or("expected RepositoryDisappeared")?;
    assert_eq!(fail1.request, req1);
    assert!(matches!(
        fail1.error,
        InspectionError::RepositoryDisappeared { .. }
    ));

    let malformed_inspector = WorktreeInspector::new(
        FailingMockRunner {
            error: InspectionError::MalformedOutput {
                command: String::from("status"),
                detail: String::from("truncated"),
            },
        },
        ProcessConfig::default(),
    );
    let req2 = guard.next_request(HostKind::current(), root.host_path().clone(), None);
    let fail2 = malformed_inspector
        .inspect_snapshot(req2.clone(), &root)
        .err()
        .ok_or("expected MalformedOutput")?;
    assert_eq!(fail2.request, req2);
    assert!(matches!(
        fail2.error,
        InspectionError::MalformedOutput { .. }
    ));
    Ok(())
}

fn inspect_pair_concurrently(
    inspector: &WorktreeInspector,
    primary_root: &TrustedRoot,
    linked_root: &TrustedRoot,
    guard_a: &mut ResponseGuard,
    guard_b: &mut ResponseGuard,
) -> Result<
    (
        machina_worktree::WorktreeSnapshot,
        machina_worktree::WorktreeSnapshot,
    ),
    Box<dyn Error>,
> {
    let req_a = guard_a.next_request(HostKind::current(), primary_root.host_path().clone(), None);
    let req_b = guard_b.next_request(HostKind::current(), linked_root.host_path().clone(), None);
    let (res_a, res_b) = std::thread::scope(|scope| {
        let handle_a = scope.spawn(|| inspector.inspect_snapshot(req_a, primary_root));
        let handle_b = scope.spawn(|| inspector.inspect_snapshot(req_b, linked_root));
        (handle_a.join(), handle_b.join())
    });
    let snap_a = res_a.map_err(|_| "thread A panicked")??.value;
    let snap_b = res_b.map_err(|_| "thread B panicked")??.value;
    Ok((snap_a, snap_b))
}

#[test]
fn ac5_concurrent_reads_and_stale_response_guard() -> Result<(), Box<dyn Error>> {
    let fixture = TempFixture::new("ac5-concurrency")?;
    let primary = fixture.path().join("primary");
    let linked = fixture.path().join("linked");
    init_basic_repo(&primary)?;
    run_git(
        &primary,
        &[
            "worktree",
            "add",
            "-b",
            "feature/linked",
            path_arg(&linked)?,
        ],
    )?;

    write_file(&primary.join("shared.txt"), "primary staged\n")?;
    run_git(&primary, &["add", "shared.txt"])?;
    write_file(&linked.join("shared.txt"), "linked unstaged\n")?;

    let primary_root = TrustedRoot::from_path(primary)?;
    let linked_root = TrustedRoot::from_path(linked.clone())?;
    let inspector = WorktreeInspector::with_system_git(ProcessConfig::default())?;

    let mut guard_a = ResponseGuard::new();
    let mut guard_b = ResponseGuard::new();
    let (snap_a, snap_b) = inspect_pair_concurrently(
        &inspector,
        &primary_root,
        &linked_root,
        &mut guard_a,
        &mut guard_b,
    )?;
    assert_eq!(
        snap_a.discovery.repository_id,
        snap_b.discovery.repository_id
    );
    assert_ne!(snap_a.selected_worktree.id, snap_b.selected_worktree.id);
    assert_eq!(
        find_entry(&snap_a.status.entries, b"shared.txt")?.kind,
        StatusEntryKind::Tracked {
            staged: Some(ChangeKind::Modified),
            unstaged: None,
        }
    );
    assert_eq!(
        find_entry(&snap_b.status.entries, b"shared.txt")?.kind,
        StatusEntryKind::Tracked {
            staged: None,
            unstaged: Some(ChangeKind::Modified),
        }
    );

    // Mutate only linked worktree and refresh both.
    write_file(&linked.join("only-linked.txt"), "new\n")?;
    let (refreshed_a, refreshed_b) = inspect_pair_concurrently(
        &inspector,
        &primary_root,
        &linked_root,
        &mut guard_a,
        &mut guard_b,
    )?;
    assert_eq!(refreshed_a.status.entries.len(), 1);
    assert_eq!(refreshed_b.status.entries.len(), 2);
    assert_eq!(
        find_entry(&refreshed_b.status.entries, b"only-linked.txt")?.kind,
        StatusEntryKind::Untracked
    );

    // Late/stale response rejection via ResponseGuard.
    let mut selection_guard = ResponseGuard::new();
    let stale_req = selection_guard.next_request(
        HostKind::current(),
        primary_root.host_path().clone(),
        Some(snap_a.selected_worktree.id.clone()),
    );
    let current_req = selection_guard.next_request(
        HostKind::current(),
        linked_root.host_path().clone(),
        Some(snap_b.selected_worktree.id.clone()),
    );

    let stale_outcome = inspector.inspect_snapshot(stale_req.clone(), &primary_root)?;
    let current_outcome = inspector.inspect_snapshot(current_req, &linked_root)?;
    let stale_failure = machina_worktree::InspectionFailure {
        request: stale_req,
        error: InspectionError::Cancelled {
            command: String::from("status"),
        },
    };

    assert!(selection_guard.accept_outcome(stale_outcome).is_none());
    assert!(selection_guard.accept_failure(stale_failure).is_none());
    let accepted = selection_guard
        .accept_outcome(current_outcome)
        .ok_or("current outcome should be accepted")?;
    assert_eq!(
        accepted.value.selected_worktree.id,
        snap_b.selected_worktree.id
    );
    Ok(())
}
