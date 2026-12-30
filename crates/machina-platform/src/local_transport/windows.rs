//! Windows named-pipe transport rejecting remote clients.

use crate::{auth::random_id_hex, error::TransportError};
use std::{
    io,
    path::Path,
    pin::Pin,
    task::{Context, Poll},
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncWrite, ReadBuf},
    net::windows::named_pipe::{ClientOptions, NamedPipeClient, NamedPipeServer, ServerOptions},
};

const PIPE_PREFIX: &str = r"\\.\pipe\";
const ERROR_FILE_NOT_FOUND: i32 = 2;
const ERROR_NOT_ENOUGH_MEMORY: i32 = 8;
const ERROR_OUTOFMEMORY: i32 = 14;
const ERROR_BROKEN_PIPE: i32 = 109;
const ERROR_PIPE_BUSY: i32 = 231;
const ERROR_NO_DATA: i32 = 232;
const ERROR_PIPE_NOT_CONNECTED: i32 = 233;
const ERROR_NO_SYSTEM_RESOURCES: i32 = 1450;
const CONNECT_MAX_ATTEMPTS: usize = 40;
const CONNECT_RETRY_DELAY: Duration = Duration::from_millis(5);

pub(super) fn ephemeral(_base_dir: &Path, label: &str) -> Result<String, TransportError> {
    let clean: String = label
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric() || *ch == '-')
        .take(24)
        .collect();
    let tag = if clean.is_empty() {
        "ep"
    } else {
        clean.as_str()
    };
    let nonce = random_id_hex()?;
    let raw = format!(r"{PIPE_PREFIX}machina-{tag}-{}", &nonce[..12]);
    validate_endpoint(&raw)?;
    Ok(raw)
}

pub(super) fn validate_endpoint(raw: &str) -> Result<(), TransportError> {
    if raw.len() <= PIPE_PREFIX.len()
        || raw.len() > 256
        || raw.trim() != raw
        || raw.chars().any(char::is_control)
        || !raw.starts_with(PIPE_PREFIX)
    {
        return Err(TransportError::InvalidFrame);
    }
    let suffix = &raw[PIPE_PREFIX.len()..];
    if suffix.is_empty() || suffix.contains('\\') || suffix.contains('/') {
        return Err(TransportError::InvalidFrame);
    }
    Ok(())
}

pub(super) struct PlatformListener {
    endpoint: String,
    next: NamedPipeServer,
    standby: NamedPipeServer,
}

impl PlatformListener {
    pub(super) fn bind(endpoint: &str) -> Result<Self, TransportError> {
        let next = ServerOptions::new()
            .first_pipe_instance(true)
            .reject_remote_clients(true)
            .create(endpoint)
            .map_err(|_| TransportError::Io)?;
        let standby = ServerOptions::new()
            .reject_remote_clients(true)
            .create(endpoint)
            .map_err(|_| TransportError::Io)?;
        Ok(Self {
            endpoint: endpoint.to_owned(),
            next,
            standby,
        })
    }

    pub(super) async fn accept(&mut self) -> Result<PlatformStream, TransportError> {
        if let Err(err) = self.next.connect().await {
            if matches!(
                err.raw_os_error(),
                Some(ERROR_BROKEN_PIPE | ERROR_NO_DATA | ERROR_PIPE_NOT_CONNECTED)
            ) {
                if self.next.disconnect().is_err() {
                    // Best-effort reset before retrying listen.
                }
                return Err(TransportError::TransientIo);
            }
            return Err(TransportError::Io);
        }
        let replacement = match ServerOptions::new()
            .reject_remote_clients(true)
            .create(&self.endpoint)
        {
            Ok(server) => server,
            Err(err)
                if matches!(
                    err.raw_os_error(),
                    Some(ERROR_NOT_ENOUGH_MEMORY | ERROR_OUTOFMEMORY | ERROR_NO_SYSTEM_RESOURCES)
                ) =>
            {
                if self.next.disconnect().is_err() {
                    // Best-effort reset so next returns to listening state.
                }
                return Err(TransportError::TransientIo);
            }
            Err(_) => return Err(TransportError::Io),
        };
        let pending = std::mem::replace(&mut self.standby, replacement);
        let connected = std::mem::replace(&mut self.next, pending);
        Ok(PlatformStream::Server(connected))
    }
}

pub(super) enum PlatformStream {
    Server(NamedPipeServer),
    Client(NamedPipeClient),
}

impl PlatformStream {
    pub(super) async fn connect(endpoint: &str) -> Result<Self, TransportError> {
        connect_with_retry(|| ClientOptions::new().open(endpoint))
            .await
            .map(Self::Client)
    }
}

async fn connect_with_retry<T>(
    mut open: impl FnMut() -> io::Result<T>,
) -> Result<T, TransportError> {
    for attempt in 0..CONNECT_MAX_ATTEMPTS {
        match open() {
            Ok(client) => return Ok(client),
            Err(err) if err.raw_os_error() == Some(ERROR_PIPE_BUSY) => {
                if attempt + 1 == CONNECT_MAX_ATTEMPTS {
                    break;
                }
                tokio::time::sleep(CONNECT_RETRY_DELAY).await;
            }
            Err(err) if err.raw_os_error() == Some(ERROR_FILE_NOT_FOUND) => {
                return Err(TransportError::Disconnected);
            }
            Err(_) => return Err(TransportError::Io),
        }
    }
    Err(TransportError::Timeout)
}

impl AsyncRead for PlatformStream {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        match self.get_mut() {
            Self::Server(pipe) => Pin::new(pipe).poll_read(cx, buf),
            Self::Client(pipe) => Pin::new(pipe).poll_read(cx, buf),
        }
    }
}

impl AsyncWrite for PlatformStream {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        match self.get_mut() {
            Self::Server(pipe) => Pin::new(pipe).poll_write(cx, buf),
            Self::Client(pipe) => Pin::new(pipe).poll_write(cx, buf),
        }
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        match self.get_mut() {
            Self::Server(pipe) => Pin::new(pipe).poll_flush(cx),
            Self::Client(pipe) => Pin::new(pipe).poll_flush(cx),
        }
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        match self.get_mut() {
            Self::Server(pipe) => Pin::new(pipe).poll_shutdown(cx),
            Self::Client(pipe) => Pin::new(pipe).poll_shutdown(cx),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{CONNECT_MAX_ATTEMPTS, ERROR_PIPE_BUSY, TransportError, connect_with_retry};
    #[tokio::test]
    async fn busy_pipe_exhaustion_and_last_attempt_success() {
        for success in [true, false] {
            let mut attempts = 0;
            let result = connect_with_retry(|| {
                attempts += 1;
                if success && attempts == CONNECT_MAX_ATTEMPTS {
                    Ok(())
                } else {
                    Err(std::io::Error::from_raw_os_error(ERROR_PIPE_BUSY))
                }
            })
            .await;
            assert_eq!(attempts, CONNECT_MAX_ATTEMPTS);
            assert_eq!(
                result,
                if success {
                    Ok(())
                } else {
                    Err(TransportError::Timeout)
                }
            );
        }
    }
}
