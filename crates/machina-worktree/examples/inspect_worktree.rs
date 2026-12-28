//! Runnable read-only Git worktree inspection example (`--demo` or `<path>`).

use std::error::Error;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use machina_worktree::{
    HeadStatus, HostKind, InspectionError, InspectionFailure, ProcessConfig, ResponseGuard,
    StatusEntryKind, TrustedRoot, WorktreeBranch, WorktreeInspector, WorktreeSnapshot,
};

static COUNTER: AtomicU64 = AtomicU64::new(0);

struct DemoFixture {
    root: PathBuf,
}

impl DemoFixture {
    fn new() -> Result<Self, io::Error> {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_nanos());
        let seq = COUNTER.fetch_add(1, Ordering::Relaxed);
        let root = std::env::temp_dir().join(format!(
            "machina-worktree-demo-{}-{nanos}-{seq}",
            std::process::id()
        ));
        fs::create_dir_all(&root)?;
        Ok(Self { root })
    }

    fn path(&self) -> &Path {
        &self.root
    }
}

impl Drop for DemoFixture {
    fn drop(&mut self) {
        drop(fs::remove_dir_all(&self.root));
    }
}

fn run_git(cwd: &Path, args: &[&str]) -> Result<(), Box<dyn Error>> {
    let output = Command::new("git")
        .current_dir(cwd)
        .args([
            "-c",
            "core.autocrlf=false",
            "-c",
            "commit.gpgsign=false",
            "-c",
            "user.name=Machina Demo",
            "-c",
            "user.email=demo@example.invalid",
        ])
        .args(args)
        .output()?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("git {args:?} failed with {}: {stderr}", output.status).into());
    }
    Ok(())
}

fn path_arg(path: &Path) -> Result<&str, Box<dyn Error>> {
    path.to_str()
        .ok_or_else(|| "path is not valid UTF-8".into())
}

fn print_snapshot(label: &str, snapshot: &WorktreeSnapshot) {
    println!("=== {label} ===");
    println!("repository_id: {}", snapshot.discovery.repository_id);
    println!("host: {:?}", snapshot.selected_worktree.path.host());
    println!("worktrees ({}):", snapshot.discovery.worktrees.len());
    for wt in &snapshot.discovery.worktrees {
        let branch = match &wt.branch {
            WorktreeBranch::Attached(name) => format!("attached:{name}"),
            WorktreeBranch::Detached => String::from("detached"),
            WorktreeBranch::Bare => String::from("bare"),
            WorktreeBranch::Unborn => String::from("unborn"),
        };
        let mut flags = Vec::new();
        if wt.is_primary {
            flags.push("primary");
        }
        if wt.locked.is_some() {
            flags.push("locked");
        }
        if wt.missing {
            flags.push("missing");
        }
        if wt.prunable.is_some() {
            flags.push("prunable");
        }
        let flag_text = if flags.is_empty() {
            String::from("none")
        } else {
            flags.join(",")
        };
        println!(
            "  - {} [{}] branch={} flags={flag_text}",
            wt.path.sanitized_display(),
            wt.id,
            branch
        );
    }

    let head = match &snapshot.status.head {
        HeadStatus::Attached { branch, oid } => format!("attached {branch} ({oid})"),
        HeadStatus::Detached { oid } => format!("detached ({oid})"),
        HeadStatus::Unborn { branch } => match branch {
            Some(name) => format!("unborn {name}"),
            None => String::from("unborn"),
        },
    };
    println!(
        "selected: {} ({})",
        snapshot.selected_worktree.path.sanitized_display(),
        snapshot.selected_worktree.id
    );
    println!("head: {head}");
    match &snapshot.status.upstream {
        Some(up) => println!(
            "upstream: {} (ahead {}, behind {})",
            up.name, up.ahead, up.behind
        ),
        None => println!("upstream: none"),
    }
    println!(
        "counts: staged={} unstaged={} untracked={} conflicted={}",
        snapshot.status.staged_entries().len(),
        snapshot.status.unstaged_entries().len(),
        snapshot.status.untracked_entries().len(),
        snapshot.status.conflicted_entries().len()
    );
    for entry in &snapshot.status.entries {
        let origin = entry
            .original_path
            .as_ref()
            .map(|p| format!(" <- {}", p.sanitized_display()))
            .unwrap_or_default();
        let kind = match entry.kind {
            StatusEntryKind::Tracked { staged, unstaged } => {
                format!("tracked(staged={staged:?}, unstaged={unstaged:?})")
            }
            StatusEntryKind::Untracked => String::from("untracked"),
            StatusEntryKind::Conflicted { conflict } => format!("conflicted({conflict:?})"),
        };
        println!("  * {}{origin} : {kind}", entry.path.sanitized_display());
    }
}

fn setup_demo_repo(base: &Path) -> Result<(PathBuf, PathBuf, PathBuf), Box<dyn Error>> {
    let primary = base.join("primary");
    let linked = base.join("linked");
    let detached = base.join("detached");
    fs::create_dir_all(&primary)?;

    run_git(&primary, &["init", "-b", "main"])?;
    fs::write(primary.join("shared.txt"), "base content\n")?;
    fs::write(
        primary.join("before-rename.txt"),
        "distinct rename content for synthetic machina demo 1234567890\n",
    )?;
    run_git(&primary, &["add", "."])?;
    run_git(&primary, &["commit", "-m", "initial commit"])?;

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
    run_git(
        &primary,
        &["worktree", "add", "--detach", path_arg(&detached)?],
    )?;

    // Primary: staged + unstaged edit on shared.txt and staged rename.
    fs::write(primary.join("shared.txt"), "primary staged edit\n")?;
    run_git(&primary, &["add", "shared.txt"])?;
    fs::write(primary.join("shared.txt"), "primary unstaged edit\n")?;
    run_git(&primary, &["mv", "before-rename.txt", "after-rename.txt"])?;

    // Linked: distinct unstaged edit on shared.txt.
    fs::write(linked.join("shared.txt"), "linked unstaged edit\n")?;
    Ok((primary, linked, detached))
}

fn run_demo() -> Result<(), Box<dyn Error>> {
    let fixture = DemoFixture::new()?;
    let (primary, linked, detached) = setup_demo_repo(fixture.path())?;

    let primary_root = TrustedRoot::from_path(primary)?;
    let linked_root = TrustedRoot::from_path(linked.clone())?;
    let detached_root = TrustedRoot::from_path(detached)?;
    let inspector = WorktreeInspector::with_system_git(ProcessConfig::default())?;

    let mut primary_guard = ResponseGuard::new();
    let mut linked_guard = ResponseGuard::new();
    let p_req =
        primary_guard.next_request(HostKind::current(), primary_root.host_path().clone(), None);
    let l_req =
        linked_guard.next_request(HostKind::current(), linked_root.host_path().clone(), None);

    let (p_res, l_res) = std::thread::scope(|scope| {
        let ph = scope.spawn(|| inspector.inspect_snapshot(p_req, &primary_root));
        let lh = scope.spawn(|| inspector.inspect_snapshot(l_req, &linked_root));
        (ph.join(), lh.join())
    });
    let primary_snap = p_res.map_err(|_| "primary thread panicked")??.value;
    let linked_snap = l_res.map_err(|_| "linked thread panicked")??.value;

    print_snapshot("demo: primary (concurrent read)", &primary_snap);
    print_snapshot("demo: linked (concurrent read)", &linked_snap);

    let mut detached_guard = ResponseGuard::new();
    let d_req =
        detached_guard.next_request(HostKind::current(), detached_root.host_path().clone(), None);
    let detached_snap = inspector.inspect_snapshot(d_req, &detached_root)?.value;
    print_snapshot("demo: detached worktree", &detached_snap);

    // Mutate only linked worktree and refresh both.
    fs::write(linked.join("note.txt"), "added in linked only\n")?;
    let refreshed_primary = inspector
        .inspect_snapshot(
            primary_guard.next_request(HostKind::current(), primary_root.host_path().clone(), None),
            &primary_root,
        )?
        .value;
    let refreshed_linked = inspector
        .inspect_snapshot(
            linked_guard.next_request(HostKind::current(), linked_root.host_path().clone(), None),
            &linked_root,
        )?
        .value;
    println!("=== demo: refresh after mutating linked only ===");
    println!(
        "primary entries={} linked entries={}",
        refreshed_primary.status.entries.len(),
        refreshed_linked.status.entries.len()
    );

    // Reproduce late/stale response discarded by ResponseGuard.
    let mut selection_guard = ResponseGuard::new();
    let stale_req = selection_guard.next_request(
        HostKind::current(),
        primary_root.host_path().clone(),
        Some(primary_snap.selected_worktree.id.clone()),
    );
    let current_req = selection_guard.next_request(
        HostKind::current(),
        linked_root.host_path().clone(),
        Some(linked_snap.selected_worktree.id.clone()),
    );
    let stale_outcome = inspector.inspect_snapshot(stale_req.clone(), &primary_root)?;
    let stale_failure = InspectionFailure {
        request: stale_req,
        error: InspectionError::Cancelled {
            command: String::from("status"),
        },
    };
    let current_outcome = inspector.inspect_snapshot(current_req, &linked_root)?;
    let stale_outcome_kept = selection_guard.accept_outcome(stale_outcome).is_some();
    let stale_failure_kept = selection_guard.accept_failure(stale_failure).is_some();
    let current_kept = selection_guard.accept_outcome(current_outcome).is_some();
    println!("=== demo: stale response guard ===");
    println!(
        "stale_outcome_accepted={stale_outcome_kept} stale_failure_accepted={stale_failure_kept} current_outcome_accepted={current_kept}"
    );
    println!("demo cleanup: temporary repository removed on exit");
    Ok(())
}

fn run_path(raw_path: PathBuf) -> Result<(), Box<dyn Error>> {
    let root = TrustedRoot::from_path(raw_path)?;
    let inspector = WorktreeInspector::with_system_git(ProcessConfig::default())?;
    let mut guard = ResponseGuard::new();
    let req = guard.next_request(HostKind::current(), root.host_path().clone(), None);
    let snapshot = inspector.inspect_snapshot(req, &root)?.value;
    print_snapshot("snapshot", &snapshot);
    Ok(())
}

fn main() -> Result<(), Box<dyn Error>> {
    let mut args = std::env::args_os().skip(1);
    match args.next() {
        None => run_demo(),
        Some(flag) if flag == "--demo" => run_demo(),
        Some(path) => run_path(PathBuf::from(path)),
    }
}
