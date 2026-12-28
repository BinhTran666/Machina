//! Read-only worktree status inspection and NUL-delimited porcelain v2 parsing.

use std::ffi::OsStr;

use crate::error::InspectionError;
use crate::model::{
    ChangeKind, ConflictKind, HeadStatus, RepoRelativePath, StatusEntry, StatusEntryKind,
    UpstreamStatus, WorktreeId, WorktreeStatus,
};
use crate::process::{GitRunner, ProcessConfig, TrustedRoot};

const STATUS_COMMAND: &str = "status --porcelain=v2 --branch -z --untracked-files=all --renames";
const STATUS_ARGS: [&str; 6] = [
    "status",
    "--porcelain=v2",
    "--branch",
    "-z",
    "--untracked-files=all",
    "--renames",
];

#[derive(Default)]
struct BranchHeaders {
    oid: Option<String>,
    head: Option<String>,
    upstream: Option<String>,
    ahead_behind: Option<(u64, u64)>,
}

impl BranchHeaders {
    fn parse_line(&mut self, record: &[u8]) -> Result<(), InspectionError> {
        let header = std::str::from_utf8(record)
            .map_err(|_| malformed("branch header contains invalid UTF-8"))?;
        let Some(body) = header.strip_prefix("# ") else {
            return Err(malformed("branch header missing '# ' prefix"));
        };

        if let Some(oid) = body.strip_prefix("branch.oid ") {
            if self.oid.is_some() {
                return Err(malformed("duplicate branch.oid header"));
            }
            if oid != "(initial)" && !is_valid_oid(oid) {
                return Err(malformed("invalid branch.oid value"));
            }
            self.oid = Some(String::from(oid));
            Ok(())
        } else if let Some(head) = body.strip_prefix("branch.head ") {
            if self.head.is_some() {
                return Err(malformed("duplicate branch.head header"));
            }
            if head.is_empty() {
                return Err(malformed("empty branch.head value"));
            }
            self.head = Some(String::from(head));
            Ok(())
        } else if let Some(upstream) = body.strip_prefix("branch.upstream ") {
            if self.upstream.is_some() {
                return Err(malformed("duplicate branch.upstream header"));
            }
            if upstream.is_empty() {
                return Err(malformed("empty branch.upstream value"));
            }
            self.upstream = Some(String::from(upstream));
            Ok(())
        } else if let Some(ab) = body.strip_prefix("branch.ab ") {
            if self.ahead_behind.is_some() {
                return Err(malformed("duplicate branch.ab header"));
            }
            self.ahead_behind = Some(parse_ahead_behind(ab)?);
            Ok(())
        } else if let Some(stash) = body.strip_prefix("stash ") {
            parse_ascii_u64(stash, "invalid stash header count")?;
            Ok(())
        } else {
            Err(malformed("unknown or malformed branch header"))
        }
    }

    fn finish(self) -> Result<(HeadStatus, Option<UpstreamStatus>), InspectionError> {
        let oid = self
            .oid
            .ok_or_else(|| malformed("missing branch.oid header"))?;
        let head = self
            .head
            .ok_or_else(|| malformed("missing branch.head header"))?;

        let head_status = if oid == "(initial)" {
            let branch = if head == "(detached)" {
                None
            } else {
                Some(head)
            };
            HeadStatus::Unborn { branch }
        } else if head == "(detached)" {
            HeadStatus::Detached { oid }
        } else {
            HeadStatus::Attached { branch: head, oid }
        };

        let upstream = match (self.upstream, self.ahead_behind) {
            (Some(name), Some((ahead, behind))) => Some(UpstreamStatus {
                name,
                ahead,
                behind,
            }),
            (Some(name), None) => Some(UpstreamStatus {
                name,
                ahead: 0,
                behind: 0,
            }),
            (None, Some(_)) => {
                return Err(malformed(
                    "branch.ab header present without branch.upstream",
                ));
            }
            (None, None) => None,
        };

        Ok((head_status, upstream))
    }
}

/// Parses raw bytes emitted by `git status --porcelain=v2 --branch -z`.
///
/// # Errors
///
/// Returns [`InspectionError::MalformedOutput`] when the stream is empty, truncated, missing
/// required branch headers, or contains unknown/invalid records.
pub fn parse_status_porcelain_v2_z(
    raw: &[u8],
    worktree_id: WorktreeId,
) -> Result<WorktreeStatus, InspectionError> {
    if raw.is_empty() {
        return Err(malformed("empty status output"));
    }
    let Some(body) = raw.strip_suffix(b"\0") else {
        return Err(malformed("status output missing trailing NUL"));
    };

    let mut headers = BranchHeaders::default();
    let mut entries = Vec::new();
    let mut records = body.split(|&byte| byte == 0);

    while let Some(record) = records.next() {
        if record.is_empty() {
            return Err(malformed("empty NUL-delimited record"));
        }
        if record.starts_with(b"# ") {
            headers.parse_line(record)?;
        } else if let Some(rest) = record.strip_prefix(b"1 ") {
            entries.push(parse_ordinary_entry(rest)?);
        } else if let Some(rest) = record.strip_prefix(b"2 ") {
            let orig_path = records
                .next()
                .ok_or_else(|| malformed("truncated rename/copy record missing original path"))?;
            entries.push(parse_rename_copy_entry(rest, orig_path)?);
        } else if let Some(rest) = record.strip_prefix(b"u ") {
            entries.push(parse_unmerged_entry(rest)?);
        } else if let Some(path) = record.strip_prefix(b"? ") {
            entries.push(StatusEntry {
                path: parse_non_empty_path(path, "untracked entry has empty path")?,
                original_path: None,
                kind: StatusEntryKind::Untracked,
            });
        } else if let Some(path) = record.strip_prefix(b"! ") {
            if path.is_empty() {
                return Err(malformed("ignored entry has empty path"));
            }
        } else {
            return Err(malformed("unknown or malformed status record prefix"));
        }
    }

    let (head, upstream) = headers.finish()?;
    Ok(WorktreeStatus {
        worktree_id,
        head,
        upstream,
        entries,
    })
}

/// Inspects local status for the worktree at `worktree_root` without mutating repository state.
///
/// # Errors
///
/// Returns [`InspectionError::NotARepository`] when Git reports the root is not a repository,
/// [`InspectionError::GitFailed`] for other non-zero exit statuses,
/// [`InspectionError::MalformedOutput`] when output cannot be parsed strictly,
/// or any execution error returned by `runner`.
pub fn inspect_worktree_status(
    runner: &dyn GitRunner,
    worktree_root: &TrustedRoot,
    worktree_id: WorktreeId,
    config: &ProcessConfig,
) -> Result<WorktreeStatus, InspectionError> {
    let args: [&OsStr; 6] = STATUS_ARGS.map(OsStr::new);
    let output = runner.run_git(worktree_root, &args, config)?;
    if output.exit_code != 0 {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
        if stderr.to_ascii_lowercase().contains("not a git repository") {
            return Err(InspectionError::NotARepository {
                path: worktree_root.host_path().clone(),
            });
        }
        return Err(InspectionError::GitFailed {
            command: String::from(STATUS_COMMAND),
            exit_code: Some(output.exit_code),
            stderr,
        });
    }
    parse_status_porcelain_v2_z(&output.stdout, worktree_id)
}

fn malformed(detail: &str) -> InspectionError {
    InspectionError::MalformedOutput {
        command: String::from(STATUS_COMMAND),
        detail: String::from(detail),
    }
}

fn is_valid_oid(oid: &str) -> bool {
    (oid.len() == 40 || oid.len() == 64) && oid.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn parse_ascii_u64(digits: &str, detail: &str) -> Result<u64, InspectionError> {
    if digits.is_empty() || !digits.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(malformed(detail));
    }
    digits.parse::<u64>().map_err(|_| malformed(detail))
}

fn parse_ahead_behind(value: &str) -> Result<(u64, u64), InspectionError> {
    let Some((ahead_raw, behind_raw)) = value.split_once(' ') else {
        return Err(malformed("branch.ab header must contain ahead and behind"));
    };
    let ahead_digits = ahead_raw
        .strip_prefix('+')
        .ok_or_else(|| malformed("branch.ab ahead count must start with '+'"))?;
    let behind_digits = behind_raw
        .strip_prefix('-')
        .ok_or_else(|| malformed("branch.ab behind count must start with '-'"))?;
    let ahead = parse_ascii_u64(ahead_digits, "invalid branch.ab ahead count")?;
    let behind = parse_ascii_u64(behind_digits, "invalid branch.ab behind count")?;
    Ok((ahead, behind))
}

fn parse_ordinary_entry(rest: &[u8]) -> Result<StatusEntry, InspectionError> {
    let (xy, rest) = consume_token(rest)?;
    let path = consume_metadata(rest, 6)?;
    let (staged, unstaged) = parse_xy(xy)?;
    Ok(StatusEntry {
        path: parse_non_empty_path(path, "ordinary status entry has empty path")?,
        original_path: None,
        kind: StatusEntryKind::Tracked { staged, unstaged },
    })
}

fn parse_rename_copy_entry(rest: &[u8], orig_path: &[u8]) -> Result<StatusEntry, InspectionError> {
    let (xy, rest) = consume_token(rest)?;
    let rest = consume_metadata(rest, 6)?;
    let (score, path) = consume_token(rest)?;
    validate_rename_copy_score(score)?;
    let (staged, unstaged) = parse_xy(xy)?;
    Ok(StatusEntry {
        path: parse_non_empty_path(path, "rename/copy entry has empty path")?,
        original_path: Some(parse_non_empty_path(
            orig_path,
            "rename/copy entry has empty original path",
        )?),
        kind: StatusEntryKind::Tracked { staged, unstaged },
    })
}

fn parse_unmerged_entry(rest: &[u8]) -> Result<StatusEntry, InspectionError> {
    let (xy, rest) = consume_token(rest)?;
    let path = consume_metadata(rest, 8)?;
    let conflict = parse_conflict_xy(xy)?;
    Ok(StatusEntry {
        path: parse_non_empty_path(path, "unmerged status entry has empty path")?,
        original_path: None,
        kind: StatusEntryKind::Conflicted { conflict },
    })
}

fn consume_token(input: &[u8]) -> Result<(&[u8], &[u8]), InspectionError> {
    let Some(pos) = input.iter().position(|&byte| byte == b' ') else {
        return Err(malformed("truncated status record header"));
    };
    let (token, after) = input.split_at(pos);
    if token.is_empty() {
        return Err(malformed("empty metadata token in status record"));
    }
    if !token.is_ascii() {
        return Err(malformed("non-ASCII metadata token in status record"));
    }
    let remainder = after
        .strip_prefix(b" ")
        .ok_or_else(|| malformed("missing space delimiter in status record"))?;
    Ok((token, remainder))
}

fn consume_metadata(mut rest: &[u8], count: usize) -> Result<&[u8], InspectionError> {
    for _ in 0..count {
        let (_token, next) = consume_token(rest)?;
        rest = next;
    }
    Ok(rest)
}

fn parse_non_empty_path(bytes: &[u8], detail: &str) -> Result<RepoRelativePath, InspectionError> {
    if bytes.is_empty() {
        return Err(malformed(detail));
    }
    Ok(RepoRelativePath::from_raw_bytes(bytes.to_vec()))
}

fn validate_rename_copy_score(score: &[u8]) -> Result<(), InspectionError> {
    let Some((&kind, digits)) = score.split_first() else {
        return Err(malformed("rename/copy score token is empty"));
    };
    if !matches!(kind, b'R' | b'C') || digits.is_empty() || !digits.iter().all(u8::is_ascii_digit) {
        return Err(malformed("invalid rename/copy score token"));
    }
    Ok(())
}

fn parse_change_kind(byte: u8) -> Result<Option<ChangeKind>, InspectionError> {
    match byte {
        b'.' => Ok(None),
        b'M' => Ok(Some(ChangeKind::Modified)),
        b'A' => Ok(Some(ChangeKind::Added)),
        b'D' => Ok(Some(ChangeKind::Deleted)),
        b'R' => Ok(Some(ChangeKind::Renamed)),
        b'C' => Ok(Some(ChangeKind::Copied)),
        b'T' => Ok(Some(ChangeKind::TypeChanged)),
        _ => Err(malformed("unknown change kind in XY status field")),
    }
}

fn parse_xy(xy: &[u8]) -> Result<(Option<ChangeKind>, Option<ChangeKind>), InspectionError> {
    let [x, y] = xy else {
        return Err(malformed("XY status field must be exactly 2 bytes"));
    };
    let staged = parse_change_kind(*x)?;
    let unstaged = parse_change_kind(*y)?;
    if staged.is_none() && unstaged.is_none() {
        return Err(malformed("XY status field cannot be '..'"));
    }
    Ok((staged, unstaged))
}

fn parse_conflict_xy(xy: &[u8]) -> Result<ConflictKind, InspectionError> {
    match xy {
        b"DD" => Ok(ConflictKind::BothDeleted),
        b"AU" => Ok(ConflictKind::AddedByUs),
        b"UD" => Ok(ConflictKind::DeletedByThem),
        b"UA" => Ok(ConflictKind::AddedByThem),
        b"DU" => Ok(ConflictKind::DeletedByUs),
        b"AA" => Ok(ConflictKind::BothAdded),
        b"UU" => Ok(ConflictKind::BothModified),
        _ => Err(malformed("unknown conflict code in unmerged status record")),
    }
}
