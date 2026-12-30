//! Unix domain socket transport inside a private 0o700 leaf directory with peer UID verification.

use crate::{auth::random_id_hex, error::TransportError};
use std::{
    fs::{self, File, OpenOptions, Permissions},
    io::{self, ErrorKind},
    os::unix::{
        fs::{DirBuilderExt, FileTypeExt, MetadataExt, OpenOptionsExt, PermissionsExt},
        net::UnixStream as StdUnixStream,
    },
    path::{Path, PathBuf},
    pin::Pin,
    task::{Context, Poll},
};
use tokio::{
    io::{AsyncRead, AsyncWrite, ReadBuf},
    net::{UnixListener, UnixStream},
};

const MAX_UNIX_PATH_BYTES: usize = 96;

pub(super) fn ephemeral(base_dir: &Path, _label: &str) -> Result<String, TransportError> {
    let nonce = random_id_hex()?;
    let leaf = base_dir.join(format!("m-{}", &nonce[..8]));
    let socket = leaf.join("s.sock");
    let raw = socket
        .to_str()
        .ok_or(TransportError::InvalidFrame)?
        .to_owned();
    validate_endpoint(&raw)?;
    Ok(raw)
}

pub(super) fn validate_endpoint(raw: &str) -> Result<(), TransportError> {
    if raw.is_empty()
        || raw.len() > MAX_UNIX_PATH_BYTES
        || raw.trim() != raw
        || raw.chars().any(char::is_control)
        || !raw.starts_with('/')
    {
        return Err(TransportError::InvalidFrame);
    }
    Ok(())
}

struct HeldLock {
    _file: File,
    path: PathBuf,
    dev: u64,
    ino: u64,
}

impl HeldLock {
    fn unlink_if_owned(&self) {
        if let Ok(meta) = fs::symlink_metadata(&self.path)
            && meta.dev() == self.dev
            && meta.ino() == self.ino
            && fs::remove_file(&self.path).is_err()
        {
            // Best-effort cleanup of the lock file we still hold.
        }
    }
}

impl Drop for HeldLock {
    fn drop(&mut self) {
        self.unlink_if_owned();
    }
}

fn acquire_endpoint_lock(lock_path: &Path) -> Result<HeldLock, TransportError> {
    if let Ok(meta) = fs::symlink_metadata(lock_path)
        && !meta.file_type().is_file()
    {
        return Err(TransportError::Unauthorized);
    }
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .open(lock_path)
        .map_err(|_| TransportError::Io)?;
    if file.try_lock().is_err() {
        return Err(TransportError::Io);
    }
    let fd_meta = file.metadata().map_err(|_| TransportError::Io)?;
    if !fd_meta.file_type().is_file() || (fd_meta.mode() & 0o077) != 0 {
        return Err(TransportError::Unauthorized);
    }
    let path_meta = fs::symlink_metadata(lock_path).map_err(|_| TransportError::Io)?;
    if path_meta.dev() != fd_meta.dev() || path_meta.ino() != fd_meta.ino() {
        return Err(TransportError::Io);
    }
    Ok(HeldLock {
        _file: file,
        path: lock_path.to_path_buf(),
        dev: fd_meta.dev(),
        ino: fd_meta.ino(),
    })
}

fn classify_accept_error(err: &io::Error) -> TransportError {
    if matches!(
        err.kind(),
        ErrorKind::ConnectionAborted
            | ErrorKind::ConnectionReset
            | ErrorKind::ConnectionRefused
            | ErrorKind::Interrupted
            | ErrorKind::WouldBlock
            | ErrorKind::OutOfMemory
    ) {
        return TransportError::TransientIo;
    }
    #[cfg(target_os = "macos")]
    const TRANSIENT_ERRNOS: &[i32] = &[12, 23, 24, 55, 100];
    #[cfg(not(target_os = "macos"))]
    const TRANSIENT_ERRNOS: &[i32] = &[12, 23, 24, 71, 105];
    if err
        .raw_os_error()
        .is_some_and(|code| TRANSIENT_ERRNOS.contains(&code))
    {
        TransportError::TransientIo
    } else {
        TransportError::Io
    }
}

pub(super) struct PlatformListener {
    path: PathBuf,
    leaf_dir: PathBuf,
    created_leaf_dir: bool,
    owner_uid: u32,
    socket_dev: u64,
    socket_ino: u64,
    listener: UnixListener,
    lock: HeldLock,
}

impl PlatformListener {
    pub(super) fn bind(endpoint: &str) -> Result<Self, TransportError> {
        let path = PathBuf::from(endpoint);
        let leaf_dir = path
            .parent()
            .ok_or(TransportError::InvalidFrame)?
            .to_path_buf();
        let created_leaf_dir = if leaf_dir.exists() {
            let meta = fs::symlink_metadata(&leaf_dir).map_err(|_| TransportError::Io)?;
            if !meta.file_type().is_dir() || (meta.mode() & 0o077) != 0 {
                return Err(TransportError::Unauthorized);
            }
            false
        } else {
            fs::DirBuilder::new()
                .mode(0o700)
                .create(&leaf_dir)
                .map_err(|_| TransportError::Io)?;
            fs::set_permissions(&leaf_dir, Permissions::from_mode(0o700))
                .map_err(|_| TransportError::Io)?;
            true
        };

        let result = Self::bind_locked(path, leaf_dir.clone(), created_leaf_dir);
        if result.is_err() && created_leaf_dir && fs::remove_dir(&leaf_dir).is_err() {
            // Best-effort cleanup; directory may already contain unrelated files.
        }
        result
    }

    fn bind_locked(
        path: PathBuf,
        leaf_dir: PathBuf,
        created_leaf_dir: bool,
    ) -> Result<Self, TransportError> {
        let mut lock_os = path.as_os_str().to_os_string();
        lock_os.push(".lock");
        let lock_path = PathBuf::from(lock_os);
        let lock = acquire_endpoint_lock(&lock_path)?;

        if let Ok(existing) = fs::symlink_metadata(&path) {
            if !existing.file_type().is_socket() {
                return Err(TransportError::Unauthorized);
            }
            match StdUnixStream::connect(&path) {
                Ok(_) => return Err(TransportError::Io),
                Err(err)
                    if matches!(
                        err.kind(),
                        ErrorKind::ConnectionRefused | ErrorKind::NotFound
                    ) =>
                {
                    fs::remove_file(&path).map_err(|_| TransportError::Io)?;
                }
                Err(_) => return Err(TransportError::Io),
            }
        }

        let listener = UnixListener::bind(&path).map_err(|_| TransportError::Io)?;
        fs::set_permissions(&path, Permissions::from_mode(0o600))
            .map_err(|_| TransportError::Io)?;
        let meta = fs::symlink_metadata(&path).map_err(|_| TransportError::Io)?;
        Ok(Self {
            path,
            leaf_dir,
            created_leaf_dir,
            owner_uid: meta.uid(),
            socket_dev: meta.dev(),
            socket_ino: meta.ino(),
            listener,
            lock,
        })
    }

    pub(super) async fn accept(&mut self) -> Result<PlatformStream, TransportError> {
        let (stream, _) = self
            .listener
            .accept()
            .await
            .map_err(|err| classify_accept_error(&err))?;
        let cred = stream
            .peer_cred()
            .map_err(|_| TransportError::AuthenticationFailed)?;
        if u64::from(cred.uid()) != u64::from(self.owner_uid) {
            return Err(TransportError::Unauthorized);
        }
        Ok(PlatformStream(stream))
    }
}

impl Drop for PlatformListener {
    fn drop(&mut self) {
        if let Ok(meta) = fs::symlink_metadata(&self.path)
            && meta.dev() == self.socket_dev
            && meta.ino() == self.socket_ino
            && fs::remove_file(&self.path).is_err()
        {
            // Best-effort cleanup of the socket path we own.
        }
        self.lock.unlink_if_owned();
        if self.created_leaf_dir && fs::remove_dir(&self.leaf_dir).is_err() {
            // Best-effort cleanup; directory may already contain unrelated files.
        }
    }
}

pub(super) struct PlatformStream(UnixStream);

impl PlatformStream {
    pub(super) async fn connect(endpoint: &str) -> Result<Self, TransportError> {
        let path = Path::new(endpoint);
        let meta = fs::symlink_metadata(path).map_err(|err| {
            if err.kind() == ErrorKind::NotFound {
                TransportError::Disconnected
            } else {
                TransportError::Io
            }
        })?;
        if !meta.file_type().is_socket() || (meta.mode() & 0o077) != 0 {
            return Err(TransportError::Unauthorized);
        }
        let expected_uid = meta.uid();
        let stream = UnixStream::connect(path).await.map_err(|err| {
            if matches!(
                err.kind(),
                ErrorKind::NotFound | ErrorKind::ConnectionRefused
            ) {
                TransportError::Disconnected
            } else {
                TransportError::Io
            }
        })?;
        let cred = stream
            .peer_cred()
            .map_err(|_| TransportError::AuthenticationFailed)?;
        if u64::from(cred.uid()) != u64::from(expected_uid) {
            return Err(TransportError::Unauthorized);
        }
        Ok(Self(stream))
    }
}

impl AsyncRead for PlatformStream {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        Pin::new(&mut self.0).poll_read(cx, buf)
    }
}

impl AsyncWrite for PlatformStream {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.0).poll_write(cx, buf)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.0).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.0).poll_shutdown(cx)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classify_accept_error_marks_transient_and_fatal_codes() {
        assert_eq!(
            classify_accept_error(&io::Error::from_raw_os_error(24)),
            TransportError::TransientIo
        );
        assert_eq!(
            classify_accept_error(&io::Error::from(ErrorKind::ConnectionAborted)),
            TransportError::TransientIo
        );
        assert_eq!(
            classify_accept_error(&io::Error::from_raw_os_error(9)),
            TransportError::Io
        );
        assert_eq!(
            classify_accept_error(&io::Error::from(ErrorKind::InvalidInput)),
            TransportError::Io
        );
    }
}
