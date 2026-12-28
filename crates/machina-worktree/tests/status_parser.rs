//! Integration tests for NUL-delimited porcelain v2 parsing and read-only status inspection.

use std::error::Error;
use std::ffi::{OsStr, OsString};
use std::sync::Mutex;

use machina_worktree::{
    ChangeKind, ConflictKind, GitRunner, HeadStatus, InspectionError, ProcessConfig, ProcessOutput,
    StatusEntryKind, TrustedRoot, UpstreamStatus, WorktreeId, inspect_worktree_status,
    parse_status_porcelain_v2_z,
};

const OID_40: &str = "0123456789abcdef0123456789abcdef01234567";
const OID_64: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

fn wt_id() -> WorktreeId {
    WorktreeId::new("wt-test")
}

fn push_record(buf: &mut Vec<u8>, bytes: &[u8]) {
    buf.extend_from_slice(bytes);
    buf.push(0);
}

fn attached_header(oid: &str, branch: &str) -> Vec<u8> {
    let mut buf = Vec::new();
    push_record(&mut buf, format!("# branch.oid {oid}").as_bytes());
    push_record(&mut buf, format!("# branch.head {branch}").as_bytes());
    buf
}

fn ordinary_record(xy: &str, path: &[u8]) -> Vec<u8> {
    let mut buf = format!("1 {xy} N... 100644 100644 100644 {OID_40} {OID_40} ").into_bytes();
    buf.extend_from_slice(path);
    buf
}

fn rename_record(xy: &str, score: &str, path: &[u8], orig_path: &[u8]) -> Vec<u8> {
    let mut buf =
        format!("2 {xy} N... 100644 100644 100644 {OID_40} {OID_40} {score} ").into_bytes();
    buf.extend_from_slice(path);
    buf.push(0);
    buf.extend_from_slice(orig_path);
    buf
}

fn conflict_record(xy: &str, path: &[u8]) -> Vec<u8> {
    let mut buf =
        format!("u {xy} N... 100644 100644 100644 100644 {OID_40} {OID_40} {OID_40} ").into_bytes();
    buf.extend_from_slice(path);
    buf
}

struct MockGitRunner {
    output: Result<ProcessOutput, InspectionError>,
    recorded_args: Mutex<Vec<Vec<OsString>>>,
}

impl MockGitRunner {
    fn returning(output: ProcessOutput) -> Self {
        Self {
            output: Ok(output),
            recorded_args: Mutex::new(Vec::new()),
        }
    }

    fn calls(&self) -> Result<Vec<Vec<OsString>>, Box<dyn Error>> {
        let guard = self
            .recorded_args
            .lock()
            .map_err(|_| "mock runner mutex poisoned")?;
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
        if let Ok(mut guard) = self.recorded_args.lock() {
            guard.push(args.iter().map(|arg| arg.to_os_string()).collect());
        }
        self.output.clone()
    }
}

#[test]
fn clean_attached_branch_with_upstream_ahead_behind() -> Result<(), Box<dyn Error>> {
    let mut raw = attached_header(OID_40, "main");
    push_record(&mut raw, b"# branch.upstream origin/main");
    push_record(&mut raw, b"# branch.ab +3 -2");
    push_record(&mut raw, b"# stash 4");

    let status = parse_status_porcelain_v2_z(&raw, wt_id())?;
    assert_eq!(status.worktree_id, wt_id());
    assert!(status.is_clean());
    assert_eq!(
        status.head,
        HeadStatus::Attached {
            branch: String::from("main"),
            oid: String::from(OID_40),
        }
    );
    assert_eq!(
        status.upstream,
        Some(UpstreamStatus {
            name: String::from("origin/main"),
            ahead: 3,
            behind: 2,
        })
    );
    Ok(())
}

#[test]
fn clean_attached_branch_without_upstream_and_upstream_without_ab() -> Result<(), Box<dyn Error>> {
    let raw_no_upstream = attached_header(OID_64, "feature/no-upstream");
    let status = parse_status_porcelain_v2_z(&raw_no_upstream, wt_id())?;
    assert!(status.is_clean());
    assert_eq!(status.upstream, None);
    assert_eq!(
        status.head,
        HeadStatus::Attached {
            branch: String::from("feature/no-upstream"),
            oid: String::from(OID_64),
        }
    );

    let mut raw_upstream_no_ab = attached_header(OID_40, "feature/gone");
    push_record(&mut raw_upstream_no_ab, b"# branch.upstream origin/gone");
    let status_gone = parse_status_porcelain_v2_z(&raw_upstream_no_ab, wt_id())?;
    assert_eq!(
        status_gone.upstream,
        Some(UpstreamStatus {
            name: String::from("origin/gone"),
            ahead: 0,
            behind: 0,
        })
    );
    Ok(())
}

#[test]
fn unborn_head_with_staged_add_and_untracked_file() -> Result<(), Box<dyn Error>> {
    let mut raw = Vec::new();
    push_record(&mut raw, b"# branch.oid (initial)");
    push_record(&mut raw, b"# branch.head main");
    push_record(&mut raw, &ordinary_record("A.", b"README.md"));
    push_record(&mut raw, b"? notes.txt");
    push_record(&mut raw, b"! target/debug/app");

    let status = parse_status_porcelain_v2_z(&raw, wt_id())?;
    assert_eq!(
        status.head,
        HeadStatus::Unborn {
            branch: Some(String::from("main")),
        }
    );
    assert_eq!(status.upstream, None);
    assert_eq!(status.entries.len(), 2);
    assert_eq!(status.staged_entries().len(), 1);
    assert_eq!(status.untracked_entries().len(), 1);
    assert_eq!(status.staged_entries()[0].path.raw_bytes(), b"README.md");
    assert_eq!(
        status.staged_entries()[0].kind,
        StatusEntryKind::Tracked {
            staged: Some(ChangeKind::Added),
            unstaged: None,
        }
    );
    assert_eq!(status.untracked_entries()[0].path.raw_bytes(), b"notes.txt");

    let mut unborn_detached = Vec::new();
    push_record(&mut unborn_detached, b"# branch.oid (initial)");
    push_record(&mut unborn_detached, b"# branch.head (detached)");
    let detached_status = parse_status_porcelain_v2_z(&unborn_detached, wt_id())?;
    assert_eq!(detached_status.head, HeadStatus::Unborn { branch: None });
    Ok(())
}

#[test]
fn detached_head_parses_oid() -> Result<(), Box<dyn Error>> {
    let raw = attached_header(OID_40, "(detached)");
    let status = parse_status_porcelain_v2_z(&raw, wt_id())?;
    assert!(status.is_clean());
    assert_eq!(
        status.head,
        HeadStatus::Detached {
            oid: String::from(OID_40),
        }
    );
    Ok(())
}

#[test]
fn dual_index_and_worktree_changes_stay_separate() -> Result<(), Box<dyn Error>> {
    let cases = [
        ("MM", ChangeKind::Modified, ChangeKind::Modified, "mm.rs"),
        ("AM", ChangeKind::Added, ChangeKind::Modified, "am.rs"),
        ("AD", ChangeKind::Added, ChangeKind::Deleted, "ad.rs"),
        ("MD", ChangeKind::Modified, ChangeKind::Deleted, "md.rs"),
        ("MT", ChangeKind::Modified, ChangeKind::TypeChanged, "mt.rs"),
    ];

    let mut raw = attached_header(OID_40, "main");
    for (xy, _, _, path) in cases {
        push_record(&mut raw, &ordinary_record(xy, path.as_bytes()));
    }

    let status = parse_status_porcelain_v2_z(&raw, wt_id())?;
    assert_eq!(status.entries.len(), cases.len());
    assert_eq!(status.staged_entries().len(), cases.len());
    assert_eq!(status.unstaged_entries().len(), cases.len());

    for (entry, (_, expected_staged, expected_unstaged, expected_path)) in
        status.entries.iter().zip(cases)
    {
        assert_eq!(entry.path.raw_bytes(), expected_path.as_bytes());
        assert_eq!(entry.original_path, None);
        assert_eq!(
            entry.kind,
            StatusEntryKind::Tracked {
                staged: Some(expected_staged),
                unstaged: Some(expected_unstaged),
            }
        );
    }
    Ok(())
}

#[test]
fn renames_and_copies_decode_both_nul_terminated_paths() -> Result<(), Box<dyn Error>> {
    let new_rename = b" new\tdir/line1\nline2.txt";
    let old_rename = b" old\tdir/orig\nfile.txt";
    let new_rm = b"moved name.rs";
    let old_rm = b"prior name.rs";
    let new_copy = b"copied dir/a\tb.rs";
    let old_copy = b"source dir/c\nd.rs";

    let mut raw = attached_header(OID_40, "main");
    push_record(
        &mut raw,
        &rename_record("R.", "R100", new_rename, old_rename),
    );
    push_record(&mut raw, &rename_record("RM", "R082", new_rm, old_rm));
    push_record(&mut raw, &rename_record("C.", "C095", new_copy, old_copy));

    let status = parse_status_porcelain_v2_z(&raw, wt_id())?;
    assert_eq!(status.entries.len(), 3);

    assert_eq!(status.entries[0].path.raw_bytes(), new_rename);
    assert_eq!(
        status.entries[0]
            .original_path
            .as_ref()
            .map(|path| path.raw_bytes()),
        Some(old_rename.as_slice())
    );
    assert_eq!(
        status.entries[0].kind,
        StatusEntryKind::Tracked {
            staged: Some(ChangeKind::Renamed),
            unstaged: None,
        }
    );

    assert_eq!(status.entries[1].path.raw_bytes(), new_rm);
    assert_eq!(
        status.entries[1]
            .original_path
            .as_ref()
            .map(|path| path.raw_bytes()),
        Some(old_rm.as_slice())
    );
    assert_eq!(
        status.entries[1].kind,
        StatusEntryKind::Tracked {
            staged: Some(ChangeKind::Renamed),
            unstaged: Some(ChangeKind::Modified),
        }
    );

    assert_eq!(status.entries[2].path.raw_bytes(), new_copy);
    assert_eq!(
        status.entries[2]
            .original_path
            .as_ref()
            .map(|path| path.raw_bytes()),
        Some(old_copy.as_slice())
    );
    assert_eq!(
        status.entries[2].kind,
        StatusEntryKind::Tracked {
            staged: Some(ChangeKind::Copied),
            unstaged: None,
        }
    );
    Ok(())
}

#[test]
fn all_seven_unmerged_conflict_codes_parse_exhaustively() -> Result<(), Box<dyn Error>> {
    let cases = [
        ("DD", ConflictKind::BothDeleted, "dd.txt"),
        ("AU", ConflictKind::AddedByUs, "au.txt"),
        ("UD", ConflictKind::DeletedByThem, "ud.txt"),
        ("UA", ConflictKind::AddedByThem, "ua.txt"),
        ("DU", ConflictKind::DeletedByUs, "du.txt"),
        ("AA", ConflictKind::BothAdded, "aa.txt"),
        ("UU", ConflictKind::BothModified, "uu.txt"),
    ];

    let mut raw = attached_header(OID_40, "main");
    for (xy, _, path) in cases {
        push_record(&mut raw, &conflict_record(xy, path.as_bytes()));
    }

    let status = parse_status_porcelain_v2_z(&raw, wt_id())?;
    assert_eq!(status.conflicted_entries().len(), cases.len());
    for (entry, (_, expected_conflict, expected_path)) in status.entries.iter().zip(cases) {
        assert_eq!(entry.path.raw_bytes(), expected_path.as_bytes());
        assert_eq!(
            entry.kind,
            StatusEntryKind::Conflicted {
                conflict: expected_conflict,
            }
        );
    }
    Ok(())
}

#[test]
fn tricky_and_non_utf8_paths_preserve_exact_bytes_and_identity() -> Result<(), Box<dyn Error>> {
    let unicode = "café/日本語/🚀.md".as_bytes();
    let mut raw = attached_header(OID_40, "main");
    push_record(
        &mut raw,
        &ordinary_record(".M", b" leading space/file name.txt"),
    );
    push_record(&mut raw, &ordinary_record(".M", unicode));
    push_record(&mut raw, &ordinary_record(".M", b"a\tb.txt"));
    push_record(&mut raw, &ordinary_record(".M", b"line1\nline2.txt"));
    push_record(&mut raw, b"? -rf");
    push_record(&mut raw, b"? --porcelain");
    push_record(&mut raw, b"? file-\xff.bin");
    push_record(&mut raw, b"? file-\xfe.bin");

    let status = parse_status_porcelain_v2_z(&raw, wt_id())?;
    assert_eq!(status.entries.len(), 8);
    assert_eq!(
        status.entries[0].path.raw_bytes(),
        b" leading space/file name.txt"
    );
    assert_eq!(status.entries[1].path.raw_bytes(), unicode);
    assert_eq!(status.entries[2].path.raw_bytes(), b"a\tb.txt");
    assert_eq!(status.entries[3].path.raw_bytes(), b"line1\nline2.txt");
    assert_eq!(status.entries[4].path.raw_bytes(), b"-rf");
    assert_eq!(status.entries[5].path.raw_bytes(), b"--porcelain");

    let bad_ff = &status.entries[6].path;
    let bad_fe = &status.entries[7].path;
    assert_eq!(bad_ff.raw_bytes(), b"file-\xff.bin");
    assert_eq!(bad_fe.raw_bytes(), b"file-\xfe.bin");
    assert_eq!(bad_ff.display(), bad_fe.display());
    assert_ne!(bad_ff.identity_key(), bad_fe.identity_key());
    Ok(())
}

#[test]
fn malformed_and_truncated_streams_are_rejected() {
    let mut missing_trailing_nul = attached_header(OID_40, "main");
    missing_trailing_nul.pop();

    let mut missing_oid = Vec::new();
    push_record(&mut missing_oid, b"# branch.head main");

    let mut missing_head = Vec::new();
    push_record(
        &mut missing_head,
        format!("# branch.oid {OID_40}").as_bytes(),
    );

    let mut ab_without_upstream = attached_header(OID_40, "main");
    push_record(&mut ab_without_upstream, b"# branch.ab +1 -0");

    let mut invalid_ab_sign = attached_header(OID_40, "main");
    push_record(&mut invalid_ab_sign, b"# branch.upstream origin/main");
    push_record(&mut invalid_ab_sign, b"# branch.ab ++1 -2");

    let mut invalid_ab_count = attached_header(OID_40, "main");
    push_record(&mut invalid_ab_count, b"# branch.upstream origin/main");
    push_record(&mut invalid_ab_count, b"# branch.ab +nope -2");

    let mut invalid_oid = Vec::new();
    push_record(&mut invalid_oid, b"# branch.oid not-an-oid");
    push_record(&mut invalid_oid, b"# branch.head main");

    let mut empty_record = attached_header(OID_40, "main");
    empty_record.push(0);

    let mut truncated_rename = attached_header(OID_40, "main");
    push_record(
        &mut truncated_rename,
        format!("2 R. N... 100644 100644 100644 {OID_40} {OID_40} R100 new.txt").as_bytes(),
    );

    let mut empty_orig_path = attached_header(OID_40, "main");
    push_record(
        &mut empty_orig_path,
        format!("2 R. N... 100644 100644 100644 {OID_40} {OID_40} R100 new.txt").as_bytes(),
    );
    empty_orig_path.push(0);

    let mut invalid_xy = attached_header(OID_40, "main");
    push_record(&mut invalid_xy, &ordinary_record("ZZ", b"a.txt"));

    let mut noop_xy = attached_header(OID_40, "main");
    push_record(&mut noop_xy, &ordinary_record("..", b"a.txt"));

    let mut invalid_conflict = attached_header(OID_40, "main");
    push_record(&mut invalid_conflict, &conflict_record("XX", b"a.txt"));

    let mut unknown_record = attached_header(OID_40, "main");
    push_record(&mut unknown_record, b"9 mystery record");

    let mut invalid_stash = attached_header(OID_40, "main");
    push_record(&mut invalid_stash, b"# stash abc");

    let cases: [(&str, Vec<u8>); 17] = [
        ("empty", Vec::new()),
        ("single_nul", vec![0]),
        ("missing_trailing_nul", missing_trailing_nul),
        ("missing_oid", missing_oid),
        ("missing_head", missing_head),
        ("ab_without_upstream", ab_without_upstream),
        ("invalid_ab_sign", invalid_ab_sign),
        ("invalid_ab_count", invalid_ab_count),
        ("invalid_oid", invalid_oid),
        ("empty_record", empty_record),
        ("truncated_rename", truncated_rename),
        ("empty_orig_path", empty_orig_path),
        ("invalid_xy", invalid_xy),
        ("noop_xy", noop_xy),
        ("invalid_conflict", invalid_conflict),
        ("unknown_record", unknown_record),
        ("invalid_stash", invalid_stash),
    ];

    for (name, input) in cases {
        let result = parse_status_porcelain_v2_z(&input, wt_id());
        assert!(
            matches!(result, Err(InspectionError::MalformedOutput { .. })),
            "expected MalformedOutput for case '{name}', got {result:?}"
        );
    }
}

#[test]
fn inspect_worktree_status_uses_exact_readonly_argv_and_maps_errors() -> Result<(), Box<dyn Error>>
{
    let root = TrustedRoot::from_path(std::env::temp_dir())?;
    let config = ProcessConfig::default();

    let ok_runner = MockGitRunner::returning(ProcessOutput {
        stdout: attached_header(OID_40, "main"),
        stderr: Vec::new(),
        exit_code: 0,
    });
    let status = inspect_worktree_status(&ok_runner, &root, wt_id(), &config)?;
    assert!(status.is_clean());
    assert_eq!(
        ok_runner.calls()?,
        vec![vec![
            OsString::from("status"),
            OsString::from("--porcelain=v2"),
            OsString::from("--branch"),
            OsString::from("-z"),
            OsString::from("--untracked-files=all"),
            OsString::from("--renames"),
        ]]
    );

    let not_repo_runner = MockGitRunner::returning(ProcessOutput {
        stdout: Vec::new(),
        stderr: b"fatal: not a git repository (or any of the parent directories): .git\n".to_vec(),
        exit_code: 128,
    });
    let err = inspect_worktree_status(&not_repo_runner, &root, wt_id(), &config);
    assert_eq!(
        err,
        Err(InspectionError::NotARepository {
            path: root.host_path().clone(),
        })
    );

    let failed_runner = MockGitRunner::returning(ProcessOutput {
        stdout: Vec::new(),
        stderr: b"fatal: index file corrupt\n".to_vec(),
        exit_code: 128,
    });
    let err = inspect_worktree_status(&failed_runner, &root, wt_id(), &config);
    assert_eq!(
        err,
        Err(InspectionError::GitFailed {
            command: String::from(
                "status --porcelain=v2 --branch -z --untracked-files=all --renames"
            ),
            exit_code: Some(128),
            stderr: String::from("fatal: index file corrupt"),
        })
    );
    Ok(())
}
