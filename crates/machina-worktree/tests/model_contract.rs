//! Unit tests for the pure domain contract in `machina_worktree::model`.

use std::error::Error;

use machina_worktree::{
    ChangeKind, ConflictKind, HeadStatus, HostKind, HostPath, InspectionError, InspectionFailure,
    InspectionOutcome, RepoRelativePath, ResponseGuard, StatusEntry, StatusEntryKind, WorktreeId,
    WorktreeStatus,
};

#[test]
fn host_path_distinguishes_colliding_invalid_utf8_bytes() {
    let first = HostPath::from_raw_bytes(vec![b'/', b'r', b'/', 0x80], HostKind::Unix);
    let second = HostPath::from_raw_bytes(vec![b'/', b'r', b'/', 0xFF], HostKind::Unix);

    assert_eq!(first.display(), second.display());
    assert!(!first.is_utf8());
    assert!(!second.is_utf8());
    assert_ne!(first.identity_key(), second.identity_key());
    assert_ne!(first, second);
    assert_eq!(first.raw_bytes(), b"/r/\x80");
    assert_eq!(second.raw_bytes(), b"/r/\xff");
}

#[test]
fn host_path_distinguishes_host_kinds_for_identical_bytes() {
    let raw = b"shared/path".to_vec();
    let windows = HostPath::from_raw_bytes(raw.clone(), HostKind::WindowsNative);
    let unix = HostPath::from_raw_bytes(raw.clone(), HostKind::Unix);
    let wsl_none = HostPath::from_raw_bytes(raw.clone(), HostKind::Wsl { distro: None });
    let wsl_ubuntu = HostPath::from_raw_bytes(
        raw.clone(),
        HostKind::Wsl {
            distro: Some(String::from("Ubuntu")),
        },
    );
    let wsl_debian = HostPath::from_raw_bytes(
        raw,
        HostKind::Wsl {
            distro: Some(String::from("Debian")),
        },
    );

    let keys = [
        windows.identity_key(),
        unix.identity_key(),
        wsl_none.identity_key(),
        wsl_ubuntu.identity_key(),
        wsl_debian.identity_key(),
    ];
    for (idx, left) in keys.iter().enumerate() {
        for right in keys.iter().skip(idx + 1) {
            assert_ne!(left, right);
        }
    }
}

#[test]
fn repo_relative_path_preserves_bytes_and_escapes_control_chars() {
    let first = RepoRelativePath::from_raw_bytes(vec![b'-', b'f', 0xC3]);
    let second = RepoRelativePath::from_raw_bytes(vec![b'-', b'f', 0xFE]);

    assert_eq!(first.display(), second.display());
    assert_ne!(first.identity_key(), second.identity_key());
    assert!(!first.is_utf8());

    let tricky = RepoRelativePath::from_raw_bytes(b"-dir/a b\tc\nd\r\x1b".to_vec());
    assert!(tricky.is_utf8());
    let sanitized = tricky.sanitized_display();
    assert!(!sanitized.contains('\t'));
    assert!(!sanitized.contains('\n'));
    assert!(!sanitized.contains('\r'));
    assert!(!sanitized.contains('\x1b'));
    assert!(sanitized.starts_with("-dir/a b"));

    let host_tricky = HostPath::from_raw_bytes(b"/tmp/a\nb\tc\x1b".to_vec(), HostKind::Unix);
    let host_sanitized = host_tricky.sanitized_display();
    assert!(!host_sanitized.contains('\n'));
    assert!(!host_sanitized.contains('\t'));
    assert!(!host_sanitized.contains('\x1b'));
}

#[test]
fn response_guard_rejects_stale_and_mismatched_responses() {
    let mut guard = ResponseGuard::new();
    let path_a = HostPath::from_raw_bytes(b"/repo/a".to_vec(), HostKind::Unix);
    let path_b = HostPath::from_raw_bytes(b"/repo/b".to_vec(), HostKind::Unix);
    let wt_a = WorktreeId::new("wt-a");
    let wt_b = WorktreeId::new("wt-b");

    let req1 = guard.next_request(HostKind::Unix, path_a.clone(), Some(wt_a.clone()));
    assert!(guard.is_current(&req1));

    let req2 = guard.next_request(HostKind::Unix, path_b.clone(), Some(wt_b.clone()));
    assert!(!guard.is_current(&req1));
    assert!(guard.is_current(&req2));

    let stale_outcome = InspectionOutcome {
        request: req1.clone(),
        value: 1_u32,
    };
    assert_eq!(guard.accept_outcome(stale_outcome), None);

    let stale_failure = InspectionFailure {
        request: req1,
        error: InspectionError::Cancelled {
            command: String::from("status"),
        },
    };
    assert_eq!(guard.accept_failure(stale_failure), None);

    let mut forged = req2.clone();
    forged.target_worktree = Some(wt_a);
    assert!(!guard.is_current(&forged));
    assert_eq!(
        guard.accept_outcome(InspectionOutcome {
            request: forged,
            value: 2_u32,
        }),
        None
    );

    let mut forged_host = req2.clone();
    forged_host.host = HostKind::WindowsNative;
    assert!(!guard.is_current(&forged_host));

    let mut forged_path = req2.clone();
    forged_path.requested_path = path_a;
    assert!(!guard.is_current(&forged_path));

    let current_outcome = InspectionOutcome {
        request: req2.clone(),
        value: 42_u32,
    };
    assert_eq!(
        guard.accept_outcome(current_outcome.clone()),
        Some(current_outcome)
    );

    let current_failure = InspectionFailure {
        request: req2,
        error: InspectionError::NotARepository { path: path_b },
    };
    assert!(current_failure.source().is_some());
    assert_eq!(
        guard.accept_failure(current_failure.clone()),
        Some(current_failure)
    );

    guard.clear();
    let req3 = guard.next_request(
        HostKind::Unix,
        HostPath::from_raw_bytes(b"/repo/c".to_vec(), HostKind::Unix),
        None,
    );
    guard.clear();
    assert!(!guard.is_current(&req3));
}

#[test]
fn worktree_status_helpers_partition_entries() {
    let clean = WorktreeStatus {
        worktree_id: WorktreeId::new("wt-clean"),
        head: HeadStatus::Unborn {
            branch: Some(String::from("main")),
        },
        upstream: None,
        entries: Vec::new(),
    };
    assert!(clean.is_clean());
    assert!(clean.staged_entries().is_empty());
    assert!(clean.unstaged_entries().is_empty());
    assert!(clean.untracked_entries().is_empty());
    assert!(clean.conflicted_entries().is_empty());

    let both = StatusEntry {
        path: RepoRelativePath::from_raw_bytes(b"both.rs".to_vec()),
        original_path: None,
        kind: StatusEntryKind::Tracked {
            staged: Some(ChangeKind::Modified),
            unstaged: Some(ChangeKind::Modified),
        },
    };
    let untracked = StatusEntry {
        path: RepoRelativePath::from_raw_bytes(b"new.txt".to_vec()),
        original_path: None,
        kind: StatusEntryKind::Untracked,
    };
    let conflicted = StatusEntry {
        path: RepoRelativePath::from_raw_bytes(b"merge.txt".to_vec()),
        original_path: None,
        kind: StatusEntryKind::Conflicted {
            conflict: ConflictKind::BothModified,
        },
    };

    let status = WorktreeStatus {
        worktree_id: WorktreeId::new("wt-dirty"),
        head: HeadStatus::Attached {
            branch: String::from("main"),
            oid: String::from("0123456789abcdef"),
        },
        upstream: None,
        entries: vec![both.clone(), untracked.clone(), conflicted.clone()],
    };

    assert!(!status.is_clean());
    assert_eq!(status.staged_entries(), vec![&both]);
    assert_eq!(status.unstaged_entries(), vec![&both]);
    assert_eq!(status.untracked_entries(), vec![&untracked]);
    assert_eq!(status.conflicted_entries(), vec![&conflicted]);
}
