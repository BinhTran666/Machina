//! Unix domain socket transport inside a private 0o700 leaf directory with peer UID verification.

use crate::{auth::random_id_hex, error::TransportError};
use std::{
    fs::{self, Permissions},
    io::{self, ErrorKind},
    os::unix::fs::{DirBuilderExt, FileTypeExt, MetadataExt, PermissionsExt},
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

pub(super) struct PlatformListener {
    path: PathBuf,
    leaf_dir: PathBuf,
    created_leaf_dir: bool,
    owner_uid: u32,
    listener: UnixListener,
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

        if let Ok(existing) = fs::symlink_metadata(&path) {
            if !existing.file_type().is_socket() {
                return Err(TransportError::Unauthorized);
            }
            fs::remove_file(&path).map_err(|_| TransportError::Io)?;
        }

        let listener = UnixListener::bind(&path).map_err(|_| TransportError::Io)?;
        fs::set_permissions(&path, Permissions::from_mode(0o600))
            .map_err(|_| TransportError::Io)?;
        let owner_uid = fs::symlink_metadata(&path)
            .map_err(|_| TransportError::Io)?
            .uid();
        Ok(Self {
            path,
            leaf_dir,
            created_leaf_dir,
            owner_uid,
            listener,
        })
    }

    pub(super) async fn accept(&mut self) -> Result<PlatformStream, TransportError> {
        let (stream, _) = self
            .listener
            .accept()
            .await
            .map_err(|_| TransportError::Io)?;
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
        if fs::remove_file(&self.path).is_ok()
            && self.created_leaf_dir
            && let Err(_err) = fs::remove_dir(&self.leaf_dir)
        {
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
