//! Windows owner-only ACL enforcement and SDDL verification using System32 tools.

#[cfg(windows)]
use crate::{auth::random_id_hex, error::TransportError};
#[cfg(windows)]
use std::{
    fs,
    os::windows::process::CommandExt,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::OnceLock,
};

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
#[cfg(windows)]
pub(super) const FILE_SHARE_READ: u32 = 0x0000_0001;

#[cfg(windows)]
static OWNER_SID: OnceLock<String> = OnceLock::new();

#[cfg(windows)]
struct TempFileGuard {
    path: PathBuf,
}

#[cfg(windows)]
impl Drop for TempFileGuard {
    fn drop(&mut self) {
        if fs::remove_file(&self.path).is_err() {
            // Best-effort cleanup of temporary icacls dump file.
        }
    }
}

#[cfg(windows)]
fn system32_tool(name: &str) -> PathBuf {
    let root = std::env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into());
    PathBuf::from(root).join("System32").join(name)
}

#[cfg(windows)]
fn absolute_tool_path(path: &Path) -> Result<PathBuf, TransportError> {
    if path.is_absolute() {
        Ok(path.to_path_buf())
    } else {
        std::env::current_dir()
            .map(|dir| dir.join(path))
            .map_err(|_| TransportError::Io)
    }
}

#[cfg(any(windows, test))]
fn parse_whoami_sid(bytes: &[u8]) -> Option<String> {
    let stdout = String::from_utf8_lossy(bytes);
    let line = stdout.lines().map(str::trim).find(|l| !l.is_empty())?;
    let (_, raw_sid) = line.rsplit_once(',')?;
    let sid = raw_sid.trim().trim_matches('"');
    let rest = sid.strip_prefix("S-1-")?;
    if !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit() || b == b'-') {
        Some(sid.to_owned())
    } else {
        None
    }
}

#[cfg(windows)]
pub(super) fn current_user_sid() -> Result<&'static str, TransportError> {
    if let Some(cached) = OWNER_SID.get() {
        return Ok(cached.as_str());
    }
    let output = Command::new(system32_tool("whoami.exe"))
        .args(["/user", "/fo", "csv", "/nh"])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map_err(|_| TransportError::Io)?;
    if !output.status.success() {
        return Err(TransportError::Io);
    }
    let sid = parse_whoami_sid(&output.stdout).ok_or(TransportError::Io)?;
    Ok(OWNER_SID.get_or_init(|| sid).as_str())
}

#[cfg(windows)]
pub(super) fn restrict_file_to_owner(path: &Path) -> Result<(), TransportError> {
    let sid = current_user_sid()?;
    let abs = absolute_tool_path(path)?;
    let grant = format!("*{sid}:(F)");
    let status = Command::new(system32_tool("icacls.exe"))
        .arg(&abs)
        .args(["/inheritance:r", "/grant:r"])
        .arg(grant)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .status()
        .map_err(|_| TransportError::Io)?;
    if !status.success() {
        return Err(TransportError::Io);
    }
    let sddl = read_file_sddl(&abs)?;
    if validate_windows_owner_only_sddl(&sddl, sid) {
        return Ok(());
    }
    let extra_sids = extract_non_owner_sids(&sddl, sid).ok_or(TransportError::Unauthorized)?;
    if extra_sids.is_empty() {
        return Err(TransportError::Unauthorized);
    }
    let mut cmd = Command::new(system32_tool("icacls.exe"));
    cmd.arg(&abs);
    for extra in extra_sids {
        cmd.args(["/remove", &format!("*{extra}")]);
    }
    let rm_status = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .status()
        .map_err(|_| TransportError::Io)?;
    if !rm_status.success() {
        return Err(TransportError::Io);
    }
    verify_owner_only_acl(&abs)
}

#[cfg(windows)]
fn decode_utf16_le(bytes: &[u8]) -> Option<String> {
    let body = bytes.strip_prefix(&[0xff, 0xfe]).unwrap_or(bytes);
    if !body.len().is_multiple_of(2) {
        return None;
    }
    let (pairs, _) = body.as_chunks::<2>();
    let units: Vec<u16> = pairs
        .iter()
        .map(|chunk| u16::from_le_bytes([chunk[0], chunk[1]]))
        .collect();
    String::from_utf16(&units).ok()
}

#[cfg(windows)]
fn read_file_sddl(abs: &Path) -> Result<String, TransportError> {
    let dump_path = std::env::temp_dir().join(format!("machina-acl-{}.tmp", random_id_hex()?));
    let _guard = TempFileGuard {
        path: dump_path.clone(),
    };
    let status = Command::new(system32_tool("icacls.exe"))
        .arg(abs)
        .arg("/save")
        .arg(&dump_path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .status()
        .map_err(|_| TransportError::Unauthorized)?;
    if !status.success() {
        return Err(TransportError::Unauthorized);
    }
    let raw = fs::read(&dump_path).map_err(|_| TransportError::Unauthorized)?;
    let text = decode_utf16_le(&raw).ok_or(TransportError::Unauthorized)?;
    let lines: Vec<&str> = text
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect();
    let [_, sddl] = lines.as_slice() else {
        return Err(TransportError::Unauthorized);
    };
    Ok((*sddl).to_owned())
}

#[cfg(windows)]
pub(super) fn verify_owner_only_acl(path: &Path) -> Result<(), TransportError> {
    let abs = absolute_tool_path(path)?;
    let sddl = read_file_sddl(&abs)?;
    let owner_sid = current_user_sid()?;
    if validate_windows_owner_only_sddl(&sddl, owner_sid) {
        Ok(())
    } else {
        Err(TransportError::Unauthorized)
    }
}

#[cfg(any(windows, test))]
fn dacl_section(sddl: &str) -> Option<&str> {
    let rest = sddl.strip_prefix("D:")?;
    let mut depth = 0usize;
    let bytes = rest.as_bytes();
    for (idx, byte) in bytes.iter().enumerate() {
        match *byte {
            b'(' => depth += 1,
            b')' => depth = depth.checked_sub(1)?,
            b'S' | b'O' | b'G' if depth == 0 && bytes.get(idx + 1) == Some(&b':') => {
                return Some(&rest[..idx]);
            }
            _ => {}
        }
    }
    if depth == 0 { Some(rest) } else { None }
}

#[cfg(any(windows, test))]
fn trustee_matches_owner(trustee: &str, owner_sid: &str) -> bool {
    if trustee == owner_sid {
        return true;
    }
    if owner_sid.starts_with("S-1-5-21-")
        && ((trustee == "LA" && owner_sid.ends_with("-500"))
            || (trustee == "LG" && owner_sid.ends_with("-501")))
    {
        return true;
    }
    matches!(
        (trustee, owner_sid),
        ("SY", "S-1-5-18") | ("BA", "S-1-5-32-544") | ("LS", "S-1-5-19") | ("NS", "S-1-5-20")
    )
}

#[cfg(any(windows, test))]
fn sddl_trustee_to_sid(trustee: &str) -> Option<&str> {
    if let Some(rest) = trustee.strip_prefix("S-1-")
        && !rest.is_empty()
        && rest.bytes().all(|b| b.is_ascii_digit() || b == b'-')
    {
        return Some(trustee);
    }
    match trustee {
        "SY" => Some("S-1-5-18"),
        "LS" => Some("S-1-5-19"),
        "NS" => Some("S-1-5-20"),
        "BA" => Some("S-1-5-32-544"),
        "BU" => Some("S-1-5-32-545"),
        "BG" => Some("S-1-5-32-546"),
        "PU" => Some("S-1-5-32-547"),
        "WD" => Some("S-1-1-0"),
        "AU" => Some("S-1-5-11"),
        "IU" => Some("S-1-5-4"),
        "SU" => Some("S-1-5-6"),
        "AN" => Some("S-1-5-7"),
        "PS" => Some("S-1-5-10"),
        "CO" => Some("S-1-3-0"),
        "CG" => Some("S-1-3-1"),
        "OW" => Some("S-1-3-4"),
        "AC" => Some("S-1-15-2-1"),
        _ => None,
    }
}

#[cfg(any(windows, test))]
fn parse_dacl_aces(sddl: &str) -> Option<(&str, Vec<[&str; 6]>)> {
    let dacl = dacl_section(sddl)?;
    let (flags, mut rest_aces) = dacl.split_once('(')?;
    let mut parsed = Vec::new();
    loop {
        let (ace, rest) = rest_aces.split_once(')')?;
        let mut iter = ace.split(';');
        let fields = [
            iter.next()?,
            iter.next()?,
            iter.next()?,
            iter.next()?,
            iter.next()?,
            iter.next()?,
        ];
        if iter.next().is_some() {
            return None;
        }
        parsed.push(fields);
        if rest.is_empty() {
            break;
        }
        rest_aces = rest.strip_prefix('(')?;
    }
    Some((flags, parsed))
}

#[cfg(any(windows, test))]
fn extract_non_owner_sids(sddl: &str, owner_sid: &str) -> Option<Vec<String>> {
    let (_, aces) = parse_dacl_aces(sddl)?;
    let mut sids: Vec<String> = Vec::new();
    for fields in aces {
        let trustee = fields[5];
        if trustee_matches_owner(trustee, owner_sid) {
            continue;
        }
        let sid = sddl_trustee_to_sid(trustee)?;
        if !sids.iter().any(|existing| existing == sid) {
            sids.push(sid.to_owned());
        }
    }
    Some(sids)
}

#[cfg(any(windows, test))]
pub(super) fn validate_windows_owner_only_sddl(sddl: &str, owner_sid: &str) -> bool {
    let Some((flags, aces)) = parse_dacl_aces(sddl) else {
        return false;
    };
    if !flags.contains('P') || flags.contains("NO_ACCESS_CONTROL") {
        return false;
    }
    let mut saw_owner_allow = false;
    for fields in aces {
        match fields[0] {
            "A" => {
                if !trustee_matches_owner(fields[5], owner_sid) {
                    return false;
                }
                saw_owner_allow = true;
            }
            "D" => {}
            _ => return false,
        }
    }
    saw_owner_allow
}

#[cfg(test)]
mod tests {
    use super::{extract_non_owner_sids, parse_whoami_sid, validate_windows_owner_only_sddl};

    const OWNER: &str = "S-1-12-1-3873209187-1194618552-1975961485-402852206";

    #[test]
    fn parses_valid_whoami_csv_sid_and_rejects_malformed() {
        assert_eq!(
            parse_whoami_sid(format!("\"DOMAIN\\user\",\"{OWNER}\"\r\n").as_bytes()).as_deref(),
            Some(OWNER)
        );
        assert_eq!(
            parse_whoami_sid(b"\"us\x82r\",\"S-1-5-21\"").as_deref(),
            Some("S-1-5-21")
        );
        assert_eq!(parse_whoami_sid(b"\"user\",\"S-1-5-\x82\""), None);
        assert_eq!(parse_whoami_sid(b"\"user\",\"S-1-\""), None);
        assert_eq!(parse_whoami_sid(b"\"user\",\"not-a-sid\""), None);
    }

    #[test]
    fn accepts_protected_owner_only_sddl_and_matching_aliases() {
        assert!(validate_windows_owner_only_sddl(
            &format!("D:PAI(A;;FA;;;{OWNER})"),
            OWNER
        ));
        assert!(validate_windows_owner_only_sddl(
            &format!("D:P(D;;FR;;;BU)(A;;FA;;;{OWNER})"),
            OWNER
        ));
        assert!(validate_windows_owner_only_sddl(
            "D:PAI(A;;FA;;;SY)S:AI(ML;;NW;;;ME)",
            "S-1-5-18"
        ));
        assert!(validate_windows_owner_only_sddl(
            "D:PAI(A;;FA;;;BA)",
            "S-1-5-32-544"
        ));
        assert!(validate_windows_owner_only_sddl(
            "D:PAI(A;;FA;;;LA)",
            "S-1-5-21-1-2-3-500"
        ));
        assert!(validate_windows_owner_only_sddl(
            "D:PAI(A;;FA;;;LG)",
            "S-1-5-21-1-2-3-501"
        ));
    }

    #[test]
    fn rejects_shared_unprotected_or_malformed_sddl() {
        for bad in [
            format!("D:AI(A;;FA;;;{OWNER})"),
            "D:P".to_owned(),
            "D:PNO_ACCESS_CONTROL(A;;FA;;;SY)".to_owned(),
            format!("D:PAI(A;;FR;;;BU)(A;;FA;;;{OWNER})"),
            format!("D:PAI(A;;FR;;;WD)(A;;FA;;;{OWNER})"),
            format!("D:PAI(A;;FR;;;AU)(A;;FA;;;{OWNER})"),
            format!("D:PAI(A;;FA;;;BA)(A;;FA;;;{OWNER})"),
            format!("D:PAI(A;;FA;;;SY)(A;;FA;;;{OWNER})"),
            format!("D:PAI(A;;FA;;;LA)(A;;FA;;;{OWNER})"),
            format!("D:PAI(A;;FA;;;LG)(A;;FA;;;{OWNER})"),
            "D:PAI(A;;FA;;;LA)".to_owned(),
            "D:PAI(A;;FA;;;LG)".to_owned(),
            format!("D:PAI(A;;FA;;;S-1-5-21-1-2-3-999)(A;;FA;;;{OWNER})"),
            format!("D:PAI(XA;;FA;;;{OWNER})"),
            format!("D:PAI(A;;FA;;;{OWNER})garbage"),
            format!("D:PAI(A;;FA;{OWNER})"),
        ] {
            assert!(!validate_windows_owner_only_sddl(&bad, OWNER), "bad={bad}");
        }
    }

    #[test]
    fn extracts_deduplicated_non_owner_sids_and_rejects_unknown_aliases() {
        let default_dacl = format!(
            "D:PAI(A;;FA;;;{OWNER})(A;;FA;;;SY)(A;;0x1200a9;;;S-1-5-5-0-3537063)(A;;FR;;;SY)"
        );
        assert_eq!(
            extract_non_owner_sids(&default_dacl, OWNER),
            Some(vec!["S-1-5-18".to_owned(), "S-1-5-5-0-3537063".to_owned(),])
        );
        assert_eq!(
            extract_non_owner_sids(
                "D:PAI(A;;FA;;;LA)(A;;FA;;;BA)(A;;FA;;;SY)",
                "S-1-5-21-1-2-3-500"
            ),
            Some(vec!["S-1-5-32-544".to_owned(), "S-1-5-18".to_owned()])
        );
        assert_eq!(extract_non_owner_sids("D:PAI(A;;FA;;;ZZ)", OWNER), None);
    }
}
