//! Initial failing TDD contract test for two worktrees sharing the same relative filename
//! with distinct local states (staged in primary, unstaged in linked).

use std::error::Error;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use machina_worktree::{
    ChangeKind, HostKind, ProcessConfig, ResponseGuard, StatusEntryKind, TrustedRoot,
    WorktreeInspector,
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
            "machina-worktree-{prefix}-{}-{nanos}-{seq}",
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

fn run_git(cwd: &Path, args: &[&str]) -> Result<(), Box<dyn Error>> {
    let output = Command::new("git")
        .current_dir(cwd)
        .args([
            "-c",
            "core.autocrlf=false",
            "-c",
            "commit.gpgsign=false",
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
    Ok(())
}

#[test]
fn two_worktrees_report_distinct_states_for_same_relative_file() -> Result<(), Box<dyn Error>> {
    let fixture = TempFixture::new("two-worktree-tdd")?;
    let primary_path = fixture.path().join("primary");
    let linked_path = fixture.path().join("linked");
    fs::create_dir_all(&primary_path)?;

    run_git(&primary_path, &["init", "-b", "main"])?;
    fs::write(primary_path.join("shared.txt"), "initial line\n")?;
    run_git(&primary_path, &["add", "shared.txt"])?;
    run_git(&primary_path, &["commit", "-m", "initial commit"])?;

    let linked_arg = linked_path
        .to_str()
        .ok_or("linked worktree path is not valid UTF-8")?;
    run_git(
        &primary_path,
        &["worktree", "add", "-b", "feature/linked", linked_arg],
    )?;

    // Primary: staged modification only.
    fs::write(primary_path.join("shared.txt"), "primary staged\n")?;
    run_git(&primary_path, &["add", "shared.txt"])?;

    // Linked: unstaged modification only.
    fs::write(linked_path.join("shared.txt"), "linked unstaged\n")?;

    let primary_root = TrustedRoot::from_path(primary_path)?;
    let linked_root = TrustedRoot::from_path(linked_path)?;

    let inspector = WorktreeInspector::with_system_git(ProcessConfig::default())?;
    let mut guard = ResponseGuard::new();

    let primary_req =
        guard.next_request(HostKind::current(), primary_root.host_path().clone(), None);
    let primary_snapshot = inspector
        .inspect_snapshot(primary_req, &primary_root)?
        .value;

    let linked_req = guard.next_request(HostKind::current(), linked_root.host_path().clone(), None);
    let linked_snapshot = inspector.inspect_snapshot(linked_req, &linked_root)?.value;

    assert_eq!(
        primary_snapshot.discovery.repository_id,
        linked_snapshot.discovery.repository_id
    );
    assert_ne!(
        primary_snapshot.selected_worktree.id,
        linked_snapshot.selected_worktree.id
    );

    let primary_entry = primary_snapshot
        .status
        .entries
        .iter()
        .find(|entry| entry.path.raw_bytes() == b"shared.txt")
        .ok_or("expected shared.txt entry in primary worktree")?;
    assert_eq!(
        primary_entry.kind,
        StatusEntryKind::Tracked {
            staged: Some(ChangeKind::Modified),
            unstaged: None,
        }
    );

    let linked_entry = linked_snapshot
        .status
        .entries
        .iter()
        .find(|entry| entry.path.raw_bytes() == b"shared.txt")
        .ok_or("expected shared.txt entry in linked worktree")?;
    assert_eq!(
        linked_entry.kind,
        StatusEntryKind::Tracked {
            staged: None,
            unstaged: Some(ChangeKind::Modified),
        }
    );

    Ok(())
}
