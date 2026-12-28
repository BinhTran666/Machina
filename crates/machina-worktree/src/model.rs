//! Pure domain types for host identity, worktree discovery, status inspection, and request guards.

use std::error::Error;
use std::fmt;
use std::path::PathBuf;
use std::sync::Arc;

use crate::error::InspectionError;

/// Execution host environment that owns a filesystem path.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum HostKind {
    /// Native Windows filesystem and process host.
    WindowsNative,
    /// Windows Subsystem for Linux execution host.
    Wsl {
        /// Optional distribution name when known (for example `"Ubuntu"`).
        distro: Option<String>,
    },
    /// Native Unix host (Linux or macOS).
    Unix,
}

impl HostKind {
    /// Detects the host environment of the current process.
    #[must_use]
    pub fn current() -> Self {
        if cfg!(windows) {
            return Self::WindowsNative;
        }
        if let Some(distro) = std::env::var_os("WSL_DISTRO_NAME") {
            let text = distro.to_string_lossy().into_owned();
            if !text.is_empty() {
                return Self::Wsl { distro: Some(text) };
            }
        }
        if std::env::var_os("WSL_INTEROP").is_some() {
            return Self::Wsl { distro: None };
        }
        Self::Unix
    }

    fn identity_prefix(&self) -> String {
        match self {
            Self::WindowsNative => String::from("windows"),
            Self::Wsl { distro: None } => String::from("wsl:none"),
            Self::Wsl {
                distro: Some(distro),
            } => format!("wsl:some:{}", encode_hex(distro.as_bytes())),
            Self::Unix => String::from("unix"),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct HostPathInner {
    raw_bytes: Vec<u8>,
    host: HostKind,
    identity_key: String,
    display: String,
}

/// Lossless host-qualified path that preserves exact raw bytes and collision-free identity.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct HostPath {
    inner: Arc<HostPathInner>,
}

impl HostPath {
    /// Constructs a [`HostPath`] from an owned [`PathBuf`] and its owning [`HostKind`].
    #[must_use]
    pub fn from_path_buf(path: PathBuf, host: HostKind) -> Self {
        let raw_bytes = path_buf_to_raw_bytes(path);
        Self::from_raw_bytes(raw_bytes, host)
    }

    /// Constructs a [`HostPath`] from exact raw bytes and its owning [`HostKind`].
    #[must_use]
    pub fn from_raw_bytes(raw_bytes: Vec<u8>, host: HostKind) -> Self {
        let identity_key = format!("{}:{}", host.identity_prefix(), encode_hex(&raw_bytes));
        let display = String::from_utf8_lossy(&raw_bytes).into_owned();
        Self {
            inner: Arc::new(HostPathInner {
                raw_bytes,
                host,
                identity_key,
                display,
            }),
        }
    }

    /// Returns the exact raw bytes preserved for this path.
    #[must_use]
    pub fn raw_bytes(&self) -> &[u8] {
        &self.inner.raw_bytes
    }

    /// Returns the host kind associated with this path.
    #[must_use]
    pub fn host(&self) -> &HostKind {
        &self.inner.host
    }

    /// Returns a canonical, collision-free key encoding both host and exact raw bytes.
    #[must_use]
    pub fn identity_key(&self) -> &str {
        &self.inner.identity_key
    }

    /// Returns the lossy UTF-8 display form of this path.
    #[must_use]
    pub fn display(&self) -> &str {
        &self.inner.display
    }

    /// Converts this path back into a [`PathBuf`].
    #[must_use]
    pub fn to_path_buf(&self) -> PathBuf {
        raw_bytes_to_path_buf(&self.inner.raw_bytes)
    }

    /// Returns `true` when the raw bytes are valid UTF-8.
    #[must_use]
    pub fn is_utf8(&self) -> bool {
        std::str::from_utf8(&self.inner.raw_bytes).is_ok()
    }

    /// Returns a display string with control characters escaped for safe logs and snapshots.
    #[must_use]
    pub fn sanitized_display(&self) -> String {
        sanitize_control_chars(&self.inner.display)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct RepoRelativePathInner {
    raw_bytes: Vec<u8>,
    identity_key: String,
    display: String,
}

/// Lossless repository-relative path that preserves exact raw bytes.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct RepoRelativePath {
    inner: Arc<RepoRelativePathInner>,
}

impl RepoRelativePath {
    /// Constructs a [`RepoRelativePath`] from exact raw bytes reported by Git.
    #[must_use]
    pub fn from_raw_bytes(raw_bytes: Vec<u8>) -> Self {
        let identity_key = format!("rel:{}", encode_hex(&raw_bytes));
        let display = String::from_utf8_lossy(&raw_bytes).into_owned();
        Self {
            inner: Arc::new(RepoRelativePathInner {
                raw_bytes,
                identity_key,
                display,
            }),
        }
    }

    /// Returns the exact raw bytes preserved for this repository-relative path.
    #[must_use]
    pub fn raw_bytes(&self) -> &[u8] {
        &self.inner.raw_bytes
    }

    /// Returns a canonical, collision-free key encoding the exact raw bytes.
    #[must_use]
    pub fn identity_key(&self) -> &str {
        &self.inner.identity_key
    }

    /// Returns the lossy UTF-8 display form of this path.
    #[must_use]
    pub fn display(&self) -> &str {
        &self.inner.display
    }

    /// Returns `true` when the raw bytes are valid UTF-8.
    #[must_use]
    pub fn is_utf8(&self) -> bool {
        std::str::from_utf8(&self.inner.raw_bytes).is_ok()
    }

    /// Returns a display string with control characters escaped for safe logs and snapshots.
    #[must_use]
    pub fn sanitized_display(&self) -> String {
        sanitize_control_chars(&self.inner.display)
    }
}

/// Typed opaque identifier for a Git repository (shared by all linked worktrees).
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct RepositoryId(String);

impl RepositoryId {
    /// Wraps an opaque repository identifier string.
    #[must_use]
    pub fn new(value: impl Into<String>) -> Self {
        Self(value.into())
    }

    /// Borrows the underlying identifier string.
    #[must_use]
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for RepositoryId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

/// Typed opaque identifier for an individual Git worktree.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct WorktreeId(String);

impl WorktreeId {
    /// Wraps an opaque worktree identifier string.
    #[must_use]
    pub fn new(value: impl Into<String>) -> Self {
        Self(value.into())
    }

    /// Borrows the underlying identifier string.
    #[must_use]
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for WorktreeId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

/// Identity carried through every inspection request, success outcome, and failure.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct RequestIdentity {
    /// Monotonically increasing identifier generated by a [`ResponseGuard`].
    pub request_id: u64,
    /// Host environment targeted by the request.
    pub host: HostKind,
    /// Path requested by the caller.
    pub requested_path: HostPath,
    /// Specific worktree targeted by the request, if known.
    pub target_worktree: Option<WorktreeId>,
}

/// Successful inspection result paired with its originating [`RequestIdentity`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InspectionOutcome<T> {
    /// Request identity that produced `value`.
    pub request: RequestIdentity,
    /// Result payload.
    pub value: T,
}

/// Failed inspection result paired with its originating [`RequestIdentity`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InspectionFailure {
    /// Request identity that produced `error`.
    pub request: RequestIdentity,
    /// Structured error detail.
    pub error: InspectionError,
}

impl fmt::Display for InspectionFailure {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "request {} failed for '{}': {}",
            self.request.request_id,
            self.request.requested_path.sanitized_display(),
            self.error
        )
    }
}

impl Error for InspectionFailure {
    fn source(&self) -> Option<&(dyn Error + 'static)> {
        Some(&self.error)
    }
}

/// Tracks the active inspection request so late or mismatched responses are discarded.
#[derive(Debug, Clone, Default)]
pub struct ResponseGuard {
    next_id: u64,
    active: Option<RequestIdentity>,
}

impl ResponseGuard {
    /// Creates an empty guard with no active request.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Issues and activates a new [`RequestIdentity`], superseding any prior request.
    pub fn next_request(
        &mut self,
        host: HostKind,
        requested_path: HostPath,
        target_worktree: Option<WorktreeId>,
    ) -> RequestIdentity {
        self.next_id = self.next_id.wrapping_add(1);
        let request = RequestIdentity {
            request_id: self.next_id,
            host,
            requested_path,
            target_worktree,
        };
        self.active = Some(request.clone());
        request
    }

    /// Returns `true` only when `request` matches the currently active request identity.
    #[must_use]
    pub fn is_current(&self, request: &RequestIdentity) -> bool {
        self.active.as_ref() == Some(request)
    }

    /// Accepts `outcome` only if its request identity matches the active request.
    pub fn accept_outcome<T>(
        &mut self,
        outcome: InspectionOutcome<T>,
    ) -> Option<InspectionOutcome<T>> {
        if self.is_current(&outcome.request) {
            Some(outcome)
        } else {
            None
        }
    }

    /// Accepts `failure` only if its request identity matches the active request.
    pub fn accept_failure(&mut self, failure: InspectionFailure) -> Option<InspectionFailure> {
        if self.is_current(&failure.request) {
            Some(failure)
        } else {
            None
        }
    }

    /// Clears the active request so subsequent in-flight responses are rejected.
    pub fn clear(&mut self) {
        self.active = None;
    }
}

/// Optional reason reported by Git for locked or prunable worktrees.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct WorktreeReason {
    /// Optional free-form reason text reported by Git.
    pub reason: Option<String>,
}

/// Branch attachment state reported during worktree discovery.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum WorktreeBranch {
    /// Attached to the named branch ref (for example `refs/heads/main`).
    Attached(String),
    /// Detached `HEAD`.
    Detached,
    /// Bare repository entry without a checked-out working tree.
    Bare,
    /// Attached branch without an initial commit.
    Unborn,
}

/// Metadata describing a single discovered Git worktree.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorktreeEntry {
    /// Stable opaque identifier unique to this worktree.
    pub id: WorktreeId,
    /// Identifier of the parent repository shared by all linked worktrees.
    pub repository_id: RepositoryId,
    /// Full host-qualified path to the worktree root.
    pub path: HostPath,
    /// Leaf display name (not guaranteed unique across worktrees).
    pub name: String,
    /// Whether this entry is the repository's primary worktree.
    pub is_primary: bool,
    /// Current `HEAD` object ID, when available.
    pub head_oid: Option<String>,
    /// Branch state of this worktree.
    pub branch: WorktreeBranch,
    /// Whether the entry represents a bare repository.
    pub bare: bool,
    /// Whether the worktree directory is missing on disk.
    pub missing: bool,
    /// Lock status and optional reason reported by Git.
    pub locked: Option<WorktreeReason>,
    /// Prunable status and optional reason reported by Git.
    pub prunable: Option<WorktreeReason>,
}

/// Result of discovering a Git repository and all of its registered worktrees.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RepositoryDiscovery {
    /// Stable opaque identifier shared by all worktrees in this repository.
    pub repository_id: RepositoryId,
    /// Host-qualified path to the shared Git common directory.
    pub common_git_dir: HostPath,
    /// Original query path passed to discovery.
    pub query_path: HostPath,
    /// Identifier of the worktree containing `query_path`, if matched.
    pub matched_worktree_id: Option<WorktreeId>,
    /// All worktrees reported by Git for this repository.
    pub worktrees: Vec<WorktreeEntry>,
}

/// Detailed `HEAD` state reported by `git status --porcelain=v2`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HeadStatus {
    /// `HEAD` points at a branch with an existing commit.
    Attached {
        /// Short branch name.
        branch: String,
        /// Commit object ID.
        oid: String,
    },
    /// `HEAD` is detached at a commit object ID.
    Detached {
        /// Commit object ID.
        oid: String,
    },
    /// `HEAD` points at an unborn branch with no commits yet.
    Unborn {
        /// Short branch name, when present.
        branch: Option<String>,
    },
}

/// Upstream tracking branch divergence reported by `git status --porcelain=v2`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UpstreamStatus {
    /// Upstream branch name (for example `origin/main`).
    pub name: String,
    /// Commits ahead of the upstream branch.
    pub ahead: u64,
    /// Commits behind the upstream branch.
    pub behind: u64,
}

/// Tracked file change classification in either index (staged) or worktree (unstaged).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ChangeKind {
    /// Content modified.
    Modified,
    /// File added.
    Added,
    /// File deleted.
    Deleted,
    /// File renamed.
    Renamed,
    /// File copied.
    Copied,
    /// File mode/type changed (for example symlink vs regular file).
    TypeChanged,
}

/// Merge conflict classification for unmerged entries.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ConflictKind {
    /// Deleted by both sides (`DD`).
    BothDeleted,
    /// Added by us (`AU`).
    AddedByUs,
    /// Deleted by them (`UD`).
    DeletedByThem,
    /// Added by them (`UA`).
    AddedByThem,
    /// Deleted by us (`DU`).
    DeletedByUs,
    /// Added by both sides (`AA`).
    BothAdded,
    /// Modified by both sides (`UU`).
    BothModified,
}

/// Category of a single entry reported by Git status.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum StatusEntryKind {
    /// Tracked file with optional staged and/or unstaged changes.
    Tracked {
        /// Change staged in the index, if any.
        staged: Option<ChangeKind>,
        /// Change present in the working tree, if any.
        unstaged: Option<ChangeKind>,
    },
    /// Untracked file not ignored by Git.
    Untracked,
    /// Unmerged file with a merge conflict.
    Conflicted {
        /// Conflict variant reported by Git.
        conflict: ConflictKind,
    },
}

/// Single file entry within a [`WorktreeStatus`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StatusEntry {
    /// Repository-relative path of the entry.
    pub path: RepoRelativePath,
    /// Original repository-relative path for renames and copies.
    pub original_path: Option<RepoRelativePath>,
    /// Change classification for this entry.
    pub kind: StatusEntryKind,
}

/// Inspected local status for a single Git worktree.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorktreeStatus {
    /// Identifier of the worktree that owns this status.
    pub worktree_id: WorktreeId,
    /// Current `HEAD` state.
    pub head: HeadStatus,
    /// Optional upstream tracking branch and ahead/behind counts.
    pub upstream: Option<UpstreamStatus>,
    /// Status entries returned by Git.
    pub entries: Vec<StatusEntry>,
}

impl WorktreeStatus {
    /// Returns `true` when there are no staged, unstaged, untracked, or conflicted entries.
    #[must_use]
    pub fn is_clean(&self) -> bool {
        self.entries.is_empty()
    }

    /// Returns entries that have a staged change in the index.
    #[must_use]
    pub fn staged_entries(&self) -> Vec<&StatusEntry> {
        self.entries
            .iter()
            .filter(|entry| {
                matches!(
                    entry.kind,
                    StatusEntryKind::Tracked {
                        staged: Some(_),
                        ..
                    }
                )
            })
            .collect()
    }

    /// Returns entries that have an unstaged change in the working tree.
    #[must_use]
    pub fn unstaged_entries(&self) -> Vec<&StatusEntry> {
        self.entries
            .iter()
            .filter(|entry| {
                matches!(
                    entry.kind,
                    StatusEntryKind::Tracked {
                        unstaged: Some(_),
                        ..
                    }
                )
            })
            .collect()
    }

    /// Returns untracked entries.
    #[must_use]
    pub fn untracked_entries(&self) -> Vec<&StatusEntry> {
        self.entries
            .iter()
            .filter(|entry| matches!(entry.kind, StatusEntryKind::Untracked))
            .collect()
    }

    /// Returns conflicted (unmerged) entries.
    #[must_use]
    pub fn conflicted_entries(&self) -> Vec<&StatusEntry> {
        self.entries
            .iter()
            .filter(|entry| matches!(entry.kind, StatusEntryKind::Conflicted { .. }))
            .collect()
    }
}

/// Combined discovery and status snapshot for a selected worktree.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorktreeSnapshot {
    /// Discovery result for the repository.
    pub discovery: RepositoryDiscovery,
    /// Worktree entry selected by the query path.
    pub selected_worktree: WorktreeEntry,
    /// Local status inspected for `selected_worktree`.
    pub status: WorktreeStatus,
}

fn encode_hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len().saturating_mul(2));
    for &byte in bytes {
        out.push(char::from(HEX[usize::from(byte >> 4)]));
        out.push(char::from(HEX[usize::from(byte & 0x0f)]));
    }
    out
}

fn sanitize_control_chars(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        if ch.is_control() {
            out.extend(ch.escape_default());
        } else {
            out.push(ch);
        }
    }
    out
}

#[cfg(unix)]
fn path_buf_to_raw_bytes(path: PathBuf) -> Vec<u8> {
    use std::os::unix::ffi::OsStringExt;
    path.into_os_string().into_vec()
}

#[cfg(unix)]
fn raw_bytes_to_path_buf(bytes: &[u8]) -> PathBuf {
    use std::ffi::OsString;
    use std::os::unix::ffi::OsStringExt;
    PathBuf::from(OsString::from_vec(bytes.to_vec()))
}

#[cfg(windows)]
fn path_buf_to_raw_bytes(path: PathBuf) -> Vec<u8> {
    use std::os::windows::ffi::OsStrExt;
    encode_wtf8(path.as_os_str().encode_wide())
}

#[cfg(windows)]
fn raw_bytes_to_path_buf(bytes: &[u8]) -> PathBuf {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;
    match decode_wtf8(bytes) {
        Some(units) => PathBuf::from(OsString::from_wide(&units)),
        None => PathBuf::from(String::from_utf8_lossy(bytes).into_owned()),
    }
}

#[cfg(not(any(unix, windows)))]
fn path_buf_to_raw_bytes(path: PathBuf) -> Vec<u8> {
    path.to_string_lossy().into_owned().into_bytes()
}

#[cfg(not(any(unix, windows)))]
fn raw_bytes_to_path_buf(bytes: &[u8]) -> PathBuf {
    PathBuf::from(String::from_utf8_lossy(bytes).into_owned())
}

#[cfg(windows)]
fn encode_wtf8(iter: impl Iterator<Item = u16>) -> Vec<u8> {
    let mut out = Vec::new();
    let mut units = iter.peekable();
    while let Some(unit) = units.next() {
        let code_point = if (0xD800..=0xDBFF).contains(&unit) {
            if let Some(&low) = units.peek()
                && (0xDC00..=0xDFFF).contains(&low)
            {
                units.next();
                0x10000 + ((u32::from(unit) - 0xD800) << 10) + (u32::from(low) - 0xDC00)
            } else {
                u32::from(unit)
            }
        } else {
            u32::from(unit)
        };
        push_wtf8_code_point(&mut out, code_point);
    }
    out
}

#[cfg(windows)]
fn push_wtf8_code_point(out: &mut Vec<u8>, cp: u32) {
    match cp {
        0x00..=0x7F => out.push(cp as u8),
        0x80..=0x7FF => {
            out.push((0xC0 | (cp >> 6)) as u8);
            out.push((0x80 | (cp & 0x3F)) as u8);
        }
        0x800..=0xFFFF => {
            out.push((0xE0 | (cp >> 12)) as u8);
            out.push((0x80 | ((cp >> 6) & 0x3F)) as u8);
            out.push((0x80 | (cp & 0x3F)) as u8);
        }
        _ => {
            out.push((0xF0 | (cp >> 18)) as u8);
            out.push((0x80 | ((cp >> 12) & 0x3F)) as u8);
            out.push((0x80 | ((cp >> 6) & 0x3F)) as u8);
            out.push((0x80 | (cp & 0x3F)) as u8);
        }
    }
}

#[cfg(windows)]
fn decode_wtf8(bytes: &[u8]) -> Option<Vec<u16>> {
    let mut out = Vec::with_capacity(bytes.len());
    let mut idx = 0usize;
    while idx < bytes.len() {
        let b0 = *bytes.get(idx)?;
        if b0 < 0x80 {
            out.push(u16::from(b0));
            idx += 1;
        } else if (0xC2..=0xDF).contains(&b0) {
            let b1 = *bytes.get(idx + 1)?;
            if b1 & 0xC0 != 0x80 {
                return None;
            }
            let cp = (u32::from(b0 & 0x1F) << 6) | u32::from(b1 & 0x3F);
            out.push(u16::try_from(cp).ok()?);
            idx += 2;
        } else if (0xE0..=0xEF).contains(&b0) {
            let b1 = *bytes.get(idx + 1)?;
            let b2 = *bytes.get(idx + 2)?;
            if (b1 & 0xC0 != 0x80) || (b2 & 0xC0 != 0x80) {
                return None;
            }
            let cp =
                (u32::from(b0 & 0x0F) << 12) | (u32::from(b1 & 0x3F) << 6) | u32::from(b2 & 0x3F);
            if cp < 0x800 {
                return None;
            }
            out.push(u16::try_from(cp).ok()?);
            idx += 3;
        } else if (0xF0..=0xF4).contains(&b0) {
            let b1 = *bytes.get(idx + 1)?;
            let b2 = *bytes.get(idx + 2)?;
            let b3 = *bytes.get(idx + 3)?;
            if (b1 & 0xC0 != 0x80) || (b2 & 0xC0 != 0x80) || (b3 & 0xC0 != 0x80) {
                return None;
            }
            let cp = (u32::from(b0 & 0x07) << 18)
                | (u32::from(b1 & 0x3F) << 12)
                | (u32::from(b2 & 0x3F) << 6)
                | u32::from(b3 & 0x3F);
            if !(0x10000..=0x10FFFF).contains(&cp) {
                return None;
            }
            let adjusted = cp - 0x10000;
            out.push(u16::try_from(0xD800 + (adjusted >> 10)).ok()?);
            out.push(u16::try_from(0xDC00 + (adjusted & 0x3FF)).ok()?);
            idx += 4;
        } else {
            return None;
        }
    }
    Some(out)
}
