//! Local-only OS IPC endpoint validation, listener, and client stream.

use crate::error::TransportError;
use std::path::Path;

#[cfg(unix)]
#[path = "local_transport/unix.rs"]
mod platform;
#[cfg(windows)]
#[path = "local_transport/windows.rs"]
mod platform;

/// Validated local-only IPC address (named pipe on Windows, Unix domain socket on Unix).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalEndpoint(String);

impl LocalEndpoint {
    pub fn ephemeral(base_dir: &Path, label: &str) -> Result<Self, TransportError> {
        platform::ephemeral(base_dir, label).map(Self)
    }

    pub fn from_raw(raw: String) -> Result<Self, TransportError> {
        platform::validate_endpoint(&raw)?;
        Ok(Self(raw))
    }

    #[must_use]
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

/// Local-only server listener enforcing OS-level peer restrictions.
pub struct LocalListener {
    inner: platform::PlatformListener,
}

impl LocalListener {
    pub fn bind(endpoint: &LocalEndpoint) -> Result<Self, TransportError> {
        platform::PlatformListener::bind(endpoint.as_str()).map(|inner| Self { inner })
    }

    pub async fn accept(&mut self) -> Result<LocalStream, TransportError> {
        self.inner.accept().await.map(|inner| LocalStream { inner })
    }
}

/// Local-only connected IPC byte stream.
pub struct LocalStream {
    inner: platform::PlatformStream,
}

impl LocalStream {
    pub async fn connect(endpoint: &LocalEndpoint) -> Result<Self, TransportError> {
        platform::PlatformStream::connect(endpoint.as_str())
            .await
            .map(|inner| Self { inner })
    }
}

impl tokio::io::AsyncRead for LocalStream {
    fn poll_read(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &mut tokio::io::ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.inner).poll_read(cx, buf)
    }
}

impl tokio::io::AsyncWrite for LocalStream {
    fn poll_write(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &[u8],
    ) -> std::task::Poll<std::io::Result<usize>> {
        std::pin::Pin::new(&mut self.inner).poll_write(cx, buf)
    }

    fn poll_flush(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.inner).poll_flush(cx)
    }

    fn poll_shutdown(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}
