use crate::{Failure, Host};
use std::{
    path::{Path, PathBuf},
    process::Stdio,
};
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    process::Command,
};

pub(crate) struct Output {
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
}

impl Output {
    pub(crate) fn message(&self) -> &str {
        if self.stderr.is_empty() {
            &self.stdout
        } else {
            &self.stderr
        }
    }

    pub(crate) fn advertises(&self, word: &str) -> bool {
        self.code == Some(0)
            && [&self.stdout, &self.stderr]
                .iter()
                .any(|s| s.split_ascii_whitespace().any(|w| w == word))
    }
}

pub(crate) struct Program {
    path: PathBuf,
    script: Option<PathBuf>,
}

// A WSL PATH can also expose Windows npm launchers without an .exe suffix.
fn check_host_path(host: &Host, path: &Path) -> Result<(), Failure> {
    if matches!(host, Host::Wsl(_)) {
        let windows_mount = path
            .strip_prefix("/mnt")
            .ok()
            .and_then(|p| p.iter().next())
            .is_some_and(|drive| drive.len() == 1 && drive.is_ascii());
        let windows_exe = path
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("exe"));
        if windows_mount || windows_exe {
            return Err(Failure::WrongHost);
        }
    }
    Ok(())
}

fn absolute(path: &Path, missing: Failure) -> Result<PathBuf, Failure> {
    if path.as_os_str().is_empty() {
        return Err(missing);
    }
    if !path.is_absolute() {
        return Err(Failure::UnsafePath);
    }
    #[cfg(windows)]
    if !matches!(path.components().next(), Some(std::path::Component::Prefix(p))
        if matches!(p.kind(), std::path::Prefix::Disk(_) | std::path::Prefix::VerbatimDisk(_)))
    {
        return Err(Failure::UnsafePath);
    }
    check_host_path(&Host::local(), path)?;
    let path = path.canonicalize().map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            missing
        } else {
            Failure::Unavailable
        }
    })?;
    check_host_path(&Host::local(), &path)?;
    if !path.is_file() {
        return Err(Failure::UnsafePath);
    }
    Ok(path)
}

impl Program {
    pub(crate) fn new(
        path: &Path,
        script: Option<&Path>,
        missing: Failure,
    ) -> Result<Self, Failure> {
        let path = absolute(path, missing)?;
        // Never route .cmd / .bat shims through cmd.exe.
        #[cfg(windows)]
        if !path
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("exe"))
        {
            return Err(Failure::UnsafePath);
        }
        let script = script.map(|p| absolute(p, missing)).transpose()?;
        if let Some(entry) = &script {
            let node = path
                .file_stem()
                .is_some_and(|s| s.eq_ignore_ascii_case("node"));
            if !node
                || !matches!(
                    entry.extension().and_then(|e| e.to_str()),
                    Some("js" | "mjs" | "cjs")
                )
            {
                return Err(Failure::UnsafePath);
            }
        }
        Ok(Self { path, script })
    }

    pub(crate) fn command(&self, dir: &Path, args: &[&str]) -> Command {
        let mut cmd = Command::new(&self.path);
        cmd.args(&self.script)
            .args(args)
            .current_dir(dir)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .env_remove("NODE_OPTIONS")
            .env_remove("BUN_OPTIONS")
            .env_remove("GIT_DIR")
            .env_remove("GIT_WORK_TREE")
            .env("NO_COLOR", "1");
        #[cfg(windows)]
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
        cmd
    }

    pub(crate) async fn probe(&self, dir: &Path, args: &[&str]) -> Result<Output, Failure> {
        let mut child = self.command(dir, args).stderr(Stdio::piped()).spawn()?;
        let stdout = child.stdout.take().ok_or(Failure::Unavailable)?;
        let stderr = child.stderr.take().ok_or(Failure::Unavailable)?;
        let (status, stdout, stderr) = tokio::try_join!(
            async { child.wait().await.map_err(Failure::from) },
            bounded(stdout),
            bounded(stderr)
        )?;
        Ok(Output {
            code: status.code(),
            stdout,
            stderr,
        })
    }
}

async fn bounded(pipe: impl AsyncRead + Unpin) -> Result<String, Failure> {
    const LIMIT: u64 = 64 * 1024;
    let mut bytes = Vec::new();
    pipe.take(LIMIT + 1).read_to_end(&mut bytes).await?;
    if bytes.len() as u64 > LIMIT {
        return Err(Failure::Oversized);
    }
    let mut text = String::from_utf8(bytes).map_err(|_| Failure::Malformed)?;
    text.truncate(text.trim_end().len());
    Ok(text)
}

impl From<std::io::Error> for Failure {
    fn from(_: std::io::Error) -> Self {
        Self::Unavailable
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wsl_rejects_windows_binary_and_extensionless_npm_shim() {
        let host = Host::Wsl("Ubuntu".into());
        for path in ["/mnt/c/node/codex", "/opt/bin/codex.EXE"] {
            assert_eq!(
                check_host_path(&host, Path::new(path)),
                Err(Failure::WrongHost)
            );
        }
        assert_eq!(check_host_path(&host, Path::new("/usr/bin/codex")), Ok(()));
    }
}
