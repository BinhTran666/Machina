//! Repository identity and worktree discovery plus NUL-delimited porcelain parsing.

use std::ffi::OsStr;
use std::path::PathBuf;

use crate::error::InspectionError;
use crate::model::{
    HostKind, HostPath, RepositoryDiscovery, RepositoryId, WorktreeBranch, WorktreeEntry,
    WorktreeId, WorktreeReason,
};
use crate::process::{GitRunner, ProcessConfig, TrustedRoot};

const REV_PARSE_CMD: &str = "git rev-parse --path-format=absolute --git-common-dir --is-bare-repository --is-inside-work-tree";
const TOPLEVEL_CMD: &str = "git rev-parse --path-format=absolute --show-toplevel";
const WORKTREE_LIST_CMD: &str = "git worktree list --porcelain -z";

/// Raw parsed record emitted by `git worktree list --porcelain -z`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RawWorktreeRecord {
    /// Exact raw path bytes reported on the `worktree ` line.
    pub path_bytes: Vec<u8>,
    /// Commit OID reported on the `HEAD ` line, if present.
    pub head_oid: Option<String>,
    /// Full branch ref reported on the `branch ` line, if present.
    pub branch_ref: Option<String>,
    /// Whether the `detached` flag was present.
    pub detached: bool,
    /// Whether the `bare` flag was present.
    pub bare: bool,
    /// Optional lock status and reason.
    pub locked: Option<WorktreeReason>,
    /// Optional prunable status and reason.
    pub prunable: Option<WorktreeReason>,
}

/// Classifies the [`HostKind`] indicated purely by raw path syntax.
///
/// Recognizes WSL UNC forms (`\\wsl$\...`, `//wsl$/...`, `\\wsl.localhost\...`,
/// `//wsl.localhost/...`, and extended verbatim `\\?\UNC\wsl$\...` /
/// `\\?\UNC\wsl.localhost\...`), Windows native paths (verbatim drive/UNC, drive letters,
/// and standard `\\server\share` UNC paths), and Unix absolute paths starting with `/`.
///
/// Because raw Unix syntax is indistinguishable from an in-WSL local path without host
/// context, paths like `/home/user/repo` classify as [`HostKind::Unix`]; callers such as
/// [`discover_repository`] inherit [`HostKind::Wsl`] from the query root when applicable.
#[must_use]
pub fn classify_host_path(raw: &[u8]) -> HostKind {
    if let Some(rest) = strip_verbatim_unc_prefix(raw) {
        return classify_wsl_unc_body(rest).unwrap_or(HostKind::WindowsNative);
    }
    if let Some(rest) = strip_verbatim_prefix(raw)
        && is_drive_path(rest)
    {
        return HostKind::WindowsNative;
    }
    if let Some(rest) = raw.strip_prefix(br"\\") {
        if let Some(wsl) = classify_wsl_unc_body(rest) {
            return wsl;
        }
        if is_windows_unc_body(rest) {
            return HostKind::WindowsNative;
        }
    }
    if let Some(rest) = raw.strip_prefix(b"//")
        && let Some(wsl) = classify_wsl_unc_body(rest)
    {
        return wsl;
    }
    if is_drive_path(raw) {
        return HostKind::WindowsNative;
    }
    if raw.starts_with(b"/") {
        return HostKind::Unix;
    }
    HostKind::current()
}

/// Parses raw bytes emitted by `git worktree list --porcelain -z`.
///
/// Preserves exact raw bytes for worktree paths (including spaces, tabs, newlines,
/// leading hyphens, and non-UTF-8 byte sequences) and rejects empty, truncated,
/// duplicate-field, or unknown-token output strictly.
///
/// # Errors
///
/// Returns [`InspectionError::MalformedOutput`] when the stream is empty, is not
/// NUL-terminated, contains an unterminated stanza, duplicates a field within a
/// stanza, omits the leading `worktree ` header, carries an invalid OID or non-UTF-8
/// branch ref, or includes an unrecognized attribute token.
pub fn parse_worktree_list_porcelain_z(
    raw: &[u8],
) -> Result<Vec<RawWorktreeRecord>, InspectionError> {
    if raw.is_empty() {
        return Err(malformed(
            WORKTREE_LIST_CMD,
            "empty output; expected at least one worktree stanza",
        ));
    }
    if !raw.ends_with(&[0]) {
        return Err(malformed(
            WORKTREE_LIST_CMD,
            "output is not NUL-terminated (possibly truncated)",
        ));
    }

    let body = &raw[..raw.len() - 1];
    let mut records = Vec::new();
    let mut current: Option<RawWorktreeRecord> = None;

    for field in body.split(|&b| b == 0) {
        if field.is_empty() {
            match current.take() {
                Some(record) => records.push(record),
                None => {
                    return Err(malformed(
                        WORKTREE_LIST_CMD,
                        "unexpected empty stanza separator",
                    ));
                }
            }
            continue;
        }

        match current.as_mut() {
            None => current = Some(start_worktree_record(field)?),
            Some(record) => apply_stanza_field(record, field)?,
        }
    }

    if current.is_some() {
        return Err(malformed(
            WORKTREE_LIST_CMD,
            "unterminated worktree stanza at end of stream",
        ));
    }
    if records.is_empty() {
        return Err(malformed(
            WORKTREE_LIST_CMD,
            "expected at least one worktree stanza",
        ));
    }

    Ok(records)
}

/// Discovers repository identity and registered worktrees rooted at `query_root`.
///
/// Issues only read-only Git commands (`rev-parse` and `worktree list --porcelain -z`)
/// through `runner` and never repairs or mutates repository state.
///
/// # Errors
///
/// Returns [`InspectionError::NotARepository`] when `query_root` is outside a Git
/// repository, [`InspectionError::BareRepository`] when the repository is bare with
/// no working tree, [`InspectionError::MalformedOutput`] when Git emits unexpected
/// output, [`InspectionError::GitFailed`] for other non-zero exit statuses, or any
/// runner error returned by `runner`.
pub fn discover_repository(
    runner: &dyn GitRunner,
    query_root: &TrustedRoot,
    config: &ProcessConfig,
) -> Result<RepositoryDiscovery, InspectionError> {
    let query_host = query_root.host_path().host();
    let meta = query_repo_metadata(runner, query_root, config)?;
    let common_git_dir = build_host_path(meta.common_git_dir_bytes, query_host);

    if meta.is_bare && !meta.is_inside_work_tree {
        return Err(InspectionError::BareRepository {
            path: query_root.host_path().clone(),
            common_git_dir,
        });
    }

    let toplevel_key = if meta.is_inside_work_tree {
        let toplevel_bytes = query_toplevel(runner, query_root, config)?;
        let toplevel_path = build_host_path(toplevel_bytes, query_host);
        Some(comparison_key(&toplevel_path))
    } else {
        None
    };

    let records = query_worktree_list(runner, query_root, config)?;
    let repository_id = RepositoryId::new(format!("repo:{}", common_git_dir.identity_key()));
    let current_host = HostKind::current();

    let mut worktrees = Vec::with_capacity(records.len());
    let mut matched_worktree_id = None;

    for (index, record) in records.into_iter().enumerate() {
        let entry = build_worktree_entry(index, record, &repository_id, query_host, &current_host);
        if matched_worktree_id.is_none()
            && toplevel_key.as_ref() == Some(&comparison_key(&entry.path))
        {
            matched_worktree_id = Some(entry.id.clone());
        }
        worktrees.push(entry);
    }

    Ok(RepositoryDiscovery {
        repository_id,
        common_git_dir,
        query_path: query_root.host_path().clone(),
        matched_worktree_id,
        worktrees,
    })
}

struct RepoMetadata {
    common_git_dir_bytes: Vec<u8>,
    is_bare: bool,
    is_inside_work_tree: bool,
}

fn query_repo_metadata(
    runner: &dyn GitRunner,
    query_root: &TrustedRoot,
    config: &ProcessConfig,
) -> Result<RepoMetadata, InspectionError> {
    let args = [
        OsStr::new("rev-parse"),
        OsStr::new("--path-format=absolute"),
        OsStr::new("--git-common-dir"),
        OsStr::new("--is-bare-repository"),
        OsStr::new("--is-inside-work-tree"),
    ];
    let output = runner.run_git(query_root, &args, config)?;
    if output.exit_code != 0 {
        let stderr = sanitize_stderr(&output.stderr);
        if stderr.to_ascii_lowercase().contains("not a git repository") {
            return Err(InspectionError::NotARepository {
                path: query_root.host_path().clone(),
            });
        }
        return Err(InspectionError::GitFailed {
            command: String::from(REV_PARSE_CMD),
            exit_code: Some(output.exit_code),
            stderr,
        });
    }

    let trimmed = strip_single_trailing_newline(&output.stdout);
    let Some(last_sep) = trimmed.iter().rposition(|&b| b == b'\n') else {
        return Err(malformed(
            REV_PARSE_CMD,
            "expected 3 output lines, fewer than 2 found",
        ));
    };
    let is_inside_raw = trimmed[last_sep + 1..]
        .strip_suffix(b"\r")
        .unwrap_or(&trimmed[last_sep + 1..]);
    let before_inside = trimmed[..last_sep]
        .strip_suffix(b"\r")
        .unwrap_or(&trimmed[..last_sep]);
    let Some(prev_sep) = before_inside.iter().rposition(|&b| b == b'\n') else {
        return Err(malformed(
            REV_PARSE_CMD,
            "expected 3 output lines, fewer than 3 found",
        ));
    };
    let is_bare_raw = before_inside[prev_sep + 1..]
        .strip_suffix(b"\r")
        .unwrap_or(&before_inside[prev_sep + 1..]);
    let common_git_dir = before_inside[..prev_sep]
        .strip_suffix(b"\r")
        .unwrap_or(&before_inside[..prev_sep]);
    if common_git_dir.is_empty() {
        return Err(malformed(REV_PARSE_CMD, "empty common git directory line"));
    }

    Ok(RepoMetadata {
        common_git_dir_bytes: common_git_dir.to_vec(),
        is_bare: parse_git_bool(REV_PARSE_CMD, "is-bare-repository", is_bare_raw)?,
        is_inside_work_tree: parse_git_bool(REV_PARSE_CMD, "is-inside-work-tree", is_inside_raw)?,
    })
}

fn query_toplevel(
    runner: &dyn GitRunner,
    query_root: &TrustedRoot,
    config: &ProcessConfig,
) -> Result<Vec<u8>, InspectionError> {
    let args = [
        OsStr::new("rev-parse"),
        OsStr::new("--path-format=absolute"),
        OsStr::new("--show-toplevel"),
    ];
    let output = runner.run_git(query_root, &args, config)?;
    if output.exit_code != 0 {
        return Err(InspectionError::GitFailed {
            command: String::from(TOPLEVEL_CMD),
            exit_code: Some(output.exit_code),
            stderr: sanitize_stderr(&output.stderr),
        });
    }

    let toplevel = strip_single_trailing_newline(&output.stdout);
    if toplevel.is_empty() {
        return Err(malformed(TOPLEVEL_CMD, "empty toplevel path line"));
    }
    Ok(toplevel.to_vec())
}

fn query_worktree_list(
    runner: &dyn GitRunner,
    query_root: &TrustedRoot,
    config: &ProcessConfig,
) -> Result<Vec<RawWorktreeRecord>, InspectionError> {
    let args = [
        OsStr::new("worktree"),
        OsStr::new("list"),
        OsStr::new("--porcelain"),
        OsStr::new("-z"),
    ];
    let output = runner.run_git(query_root, &args, config)?;
    if output.exit_code != 0 {
        return Err(InspectionError::GitFailed {
            command: String::from(WORKTREE_LIST_CMD),
            exit_code: Some(output.exit_code),
            stderr: sanitize_stderr(&output.stderr),
        });
    }
    parse_worktree_list_porcelain_z(&output.stdout)
}

fn build_worktree_entry(
    index: usize,
    record: RawWorktreeRecord,
    repository_id: &RepositoryId,
    query_host: &HostKind,
    current_host: &HostKind,
) -> WorktreeEntry {
    let path = build_host_path(record.path_bytes, query_host);
    let id = WorktreeId::new(format!("wt:{}", path.identity_key()));
    let name = extract_leaf_name(path.display());
    let is_unborn = record.head_oid.as_deref().is_some_and(is_all_zero_oid);

    let branch = if record.bare {
        WorktreeBranch::Bare
    } else if record.detached {
        WorktreeBranch::Detached
    } else if is_unborn {
        WorktreeBranch::Unborn
    } else if let Some(ref_name) = record.branch_ref {
        WorktreeBranch::Attached(ref_name)
    } else {
        WorktreeBranch::Detached
    };

    let head_oid = if is_unborn { None } else { record.head_oid };
    let missing = if record.bare {
        false
    } else if path.host() == current_host {
        !path.to_path_buf().exists()
            || record
                .prunable
                .as_ref()
                .and_then(|prunable| prunable.reason.as_deref())
                .is_some_and(reason_indicates_missing)
    } else {
        record.prunable.is_some()
    };

    WorktreeEntry {
        id,
        repository_id: repository_id.clone(),
        path,
        name,
        is_primary: index == 0,
        head_oid,
        branch,
        bare: record.bare,
        missing,
        locked: record.locked,
        prunable: record.prunable,
    }
}

fn start_worktree_record(field: &[u8]) -> Result<RawWorktreeRecord, InspectionError> {
    let Some(path_bytes) = field.strip_prefix(b"worktree ") else {
        return Err(malformed(
            WORKTREE_LIST_CMD,
            format!(
                "expected 'worktree ' header, got '{}'",
                String::from_utf8_lossy(field)
            ),
        ));
    };
    if path_bytes.is_empty() {
        return Err(malformed(
            WORKTREE_LIST_CMD,
            "empty path in 'worktree ' header",
        ));
    }

    Ok(RawWorktreeRecord {
        path_bytes: path_bytes.to_vec(),
        head_oid: None,
        branch_ref: None,
        detached: false,
        bare: false,
        locked: None,
        prunable: None,
    })
}

fn apply_stanza_field(record: &mut RawWorktreeRecord, field: &[u8]) -> Result<(), InspectionError> {
    if field.starts_with(b"worktree ") {
        return Err(malformed(
            WORKTREE_LIST_CMD,
            "duplicate 'worktree ' header within stanza",
        ));
    }
    if let Some(oid_bytes) = field.strip_prefix(b"HEAD ") {
        if record.head_oid.is_some() {
            return Err(malformed(
                WORKTREE_LIST_CMD,
                "duplicate HEAD field in stanza",
            ));
        }
        if !is_valid_oid(oid_bytes) {
            return Err(malformed(
                WORKTREE_LIST_CMD,
                format!("invalid HEAD OID '{}'", String::from_utf8_lossy(oid_bytes)),
            ));
        }
        let oid = std::str::from_utf8(oid_bytes)
            .map_err(|_| malformed(WORKTREE_LIST_CMD, "HEAD OID is not valid UTF-8"))?;
        record.head_oid = Some(oid.to_owned());
        return Ok(());
    }
    if let Some(branch_bytes) = field.strip_prefix(b"branch ") {
        if record.branch_ref.is_some() {
            return Err(malformed(
                WORKTREE_LIST_CMD,
                "duplicate branch field in stanza",
            ));
        }
        if branch_bytes.is_empty() {
            return Err(malformed(WORKTREE_LIST_CMD, "empty branch ref in stanza"));
        }
        let branch_ref = std::str::from_utf8(branch_bytes)
            .map_err(|_| malformed(WORKTREE_LIST_CMD, "branch ref is not valid UTF-8"))?;
        record.branch_ref = Some(branch_ref.to_owned());
        return Ok(());
    }
    if field == b"detached" {
        if record.detached {
            return Err(malformed(
                WORKTREE_LIST_CMD,
                "duplicate detached flag in stanza",
            ));
        }
        record.detached = true;
        return Ok(());
    }
    if field == b"bare" {
        if record.bare {
            return Err(malformed(
                WORKTREE_LIST_CMD,
                "duplicate bare flag in stanza",
            ));
        }
        record.bare = true;
        return Ok(());
    }
    if let Some(reason) =
        parse_optional_reason(field, b"locked", "locked", record.locked.is_some())?
    {
        record.locked = Some(reason);
        return Ok(());
    }
    if let Some(reason) =
        parse_optional_reason(field, b"prunable", "prunable", record.prunable.is_some())?
    {
        record.prunable = Some(reason);
        return Ok(());
    }

    Err(malformed(
        WORKTREE_LIST_CMD,
        format!(
            "unknown worktree attribute '{}'",
            String::from_utf8_lossy(field)
        ),
    ))
}

fn parse_optional_reason(
    field: &[u8],
    keyword: &[u8],
    label: &str,
    already_seen: bool,
) -> Result<Option<WorktreeReason>, InspectionError> {
    if field == keyword {
        if already_seen {
            return Err(malformed(
                WORKTREE_LIST_CMD,
                format!("duplicate {label} field in stanza"),
            ));
        }
        return Ok(Some(WorktreeReason { reason: None }));
    }
    if let Some(rest) = field.strip_prefix(keyword)
        && let Some(reason_bytes) = rest.strip_prefix(b" ")
    {
        if already_seen {
            return Err(malformed(
                WORKTREE_LIST_CMD,
                format!("duplicate {label} field in stanza"),
            ));
        }
        let reason = if reason_bytes.is_empty() {
            None
        } else {
            Some(String::from_utf8_lossy(reason_bytes).into_owned())
        };
        return Ok(Some(WorktreeReason { reason }));
    }
    Ok(None)
}

fn is_valid_oid(bytes: &[u8]) -> bool {
    (bytes.len() == 40 || bytes.len() == 64) && bytes.iter().all(u8::is_ascii_hexdigit)
}

fn is_all_zero_oid(oid: &str) -> bool {
    !oid.is_empty() && oid.bytes().all(|b| b == b'0')
}

fn is_sep(byte: u8) -> bool {
    byte == b'\\' || byte == b'/'
}

fn strip_prefix_ascii_ci<'a>(bytes: &'a [u8], prefix: &[u8]) -> Option<&'a [u8]> {
    if bytes.len() < prefix.len() {
        return None;
    }
    let (head, tail) = bytes.split_at(prefix.len());
    head.eq_ignore_ascii_case(prefix).then_some(tail)
}

fn strip_verbatim_prefix(raw: &[u8]) -> Option<&[u8]> {
    if raw.len() >= 4
        && ((raw[0] == b'\\' && raw[1] == b'\\' && raw[3] == b'\\')
            || (raw[0] == b'/' && raw[1] == b'/' && raw[3] == b'/'))
        && raw[2] == b'?'
    {
        Some(&raw[4..])
    } else {
        None
    }
}

fn strip_verbatim_unc_prefix(raw: &[u8]) -> Option<&[u8]> {
    let rest = strip_verbatim_prefix(raw)?;
    let after_unc = strip_prefix_ascii_ci(rest, b"UNC")?;
    let (&sep, tail) = after_unc.split_first()?;
    is_sep(sep).then_some(tail)
}

fn classify_wsl_unc_body(rest: &[u8]) -> Option<HostKind> {
    let after_host = strip_prefix_ascii_ci(rest, b"wsl.localhost")
        .or_else(|| strip_prefix_ascii_ci(rest, b"wsl$"))?;
    let Some((&sep, tail)) = after_host.split_first() else {
        return Some(HostKind::Wsl { distro: None });
    };
    if !is_sep(sep) {
        return None;
    }
    let distro_end = tail.iter().position(|&b| is_sep(b)).unwrap_or(tail.len());
    let distro_bytes = &tail[..distro_end];
    let distro = if distro_bytes.is_empty() {
        None
    } else {
        Some(String::from_utf8_lossy(distro_bytes).into_owned())
    };
    Some(HostKind::Wsl { distro })
}

fn is_drive_path(bytes: &[u8]) -> bool {
    bytes.len() >= 2
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes.len() == 2 || is_sep(bytes[2]))
}

fn is_windows_unc_body(rest: &[u8]) -> bool {
    let Some(sep_idx) = rest.iter().position(|&b| is_sep(b)) else {
        return false;
    };
    if sep_idx == 0 {
        return false;
    }
    let after_server = &rest[sep_idx + 1..];
    let share_end = after_server
        .iter()
        .position(|&b| is_sep(b))
        .unwrap_or(after_server.len());
    share_end > 0
}

fn resolve_path_host(raw: &[u8], query_host: &HostKind) -> HostKind {
    let classified = classify_host_path(raw);
    if matches!(classified, HostKind::Unix) && matches!(query_host, HostKind::Wsl { .. }) {
        query_host.clone()
    } else {
        classified
    }
}

fn build_host_path(raw_bytes: Vec<u8>, query_host: &HostKind) -> HostPath {
    let host = resolve_path_host(&raw_bytes, query_host);
    if host == HostKind::current()
        && let Ok(text) = std::str::from_utf8(&raw_bytes)
    {
        let candidate = PathBuf::from(text);
        if candidate.exists()
            && let Ok(canonical) = std::fs::canonicalize(&candidate)
        {
            return HostPath::from_path_buf(strip_windows_verbatim(canonical), host);
        }
    }
    HostPath::from_raw_bytes(raw_bytes, host)
}

#[cfg(windows)]
fn strip_windows_verbatim(path: PathBuf) -> PathBuf {
    if let Some(text) = path.to_str() {
        if let Some(rest) = strip_verbatim_unc_prefix(text.as_bytes())
            && let Ok(rest_str) = std::str::from_utf8(rest)
        {
            return PathBuf::from(format!(r"\\{rest_str}"));
        }
        if let Some(rest) = strip_verbatim_prefix(text.as_bytes())
            && is_drive_path(rest)
            && let Ok(rest_str) = std::str::from_utf8(rest)
        {
            return PathBuf::from(rest_str);
        }
    }
    path
}

#[cfg(not(windows))]
fn strip_windows_verbatim(path: PathBuf) -> PathBuf {
    path
}

fn comparison_key(path: &HostPath) -> (HostKind, Vec<u8>) {
    let host = path.host().clone();
    let key_bytes = match host {
        HostKind::WindowsNative => normalize_windows_key(path.raw_bytes()),
        HostKind::Unix | HostKind::Wsl { .. } => {
            strip_trailing_unix_slashes(path.raw_bytes()).to_vec()
        }
    };
    (host, key_bytes)
}

fn normalize_windows_key(raw: &[u8]) -> Vec<u8> {
    let mut normalized = if let Some(rest) = strip_verbatim_unc_prefix(raw) {
        let mut buf = Vec::with_capacity(rest.len().saturating_add(2));
        buf.extend_from_slice(b"//");
        buf.extend_from_slice(rest);
        buf
    } else if let Some(rest) = strip_verbatim_prefix(raw)
        && is_drive_path(rest)
    {
        rest.to_vec()
    } else {
        raw.to_vec()
    };

    for byte in &mut normalized {
        if *byte == b'\\' {
            *byte = b'/';
        } else {
            *byte = byte.to_ascii_lowercase();
        }
    }

    while normalized.len() > 1 && normalized.ends_with(b"/") {
        if normalized.len() == 3 && normalized[0].is_ascii_alphabetic() && normalized[1] == b':' {
            break;
        }
        normalized.pop();
    }
    normalized
}

fn strip_trailing_unix_slashes(raw: &[u8]) -> &[u8] {
    let mut end = raw.len();
    while end > 1 && raw[end - 1] == b'/' {
        end -= 1;
    }
    &raw[..end]
}

fn strip_single_trailing_newline(raw: &[u8]) -> &[u8] {
    let without_lf = raw.strip_suffix(b"\n").unwrap_or(raw);
    without_lf.strip_suffix(b"\r").unwrap_or(without_lf)
}

fn parse_git_bool(command: &str, field: &str, raw: &[u8]) -> Result<bool, InspectionError> {
    match raw {
        b"true" => Ok(true),
        b"false" => Ok(false),
        _ => Err(malformed(
            command,
            format!(
                "invalid boolean for {field}: '{}'",
                String::from_utf8_lossy(raw)
            ),
        )),
    }
}

fn extract_leaf_name(display: &str) -> String {
    let trimmed = display.trim_end_matches(['/', '\\']);
    if trimmed.is_empty() {
        return display.to_owned();
    }
    match trimmed.rsplit(['/', '\\']).next() {
        Some(leaf) if !leaf.is_empty() => leaf.to_owned(),
        _ => display.to_owned(),
    }
}

fn reason_indicates_missing(reason: &str) -> bool {
    let lower = reason.to_ascii_lowercase();
    lower.contains("non-existent") || lower.contains("does not exist") || lower.contains("missing")
}

fn sanitize_stderr(raw: &[u8]) -> String {
    let text = String::from_utf8_lossy(raw);
    let trimmed = text.trim();
    let mut out = String::with_capacity(trimmed.len());
    for ch in trimmed.chars() {
        if ch.is_control() {
            out.extend(ch.escape_default());
        } else {
            out.push(ch);
        }
    }
    out
}

fn malformed(command: &str, detail: impl Into<String>) -> InspectionError {
    InspectionError::MalformedOutput {
        command: String::from(command),
        detail: detail.into(),
    }
}
