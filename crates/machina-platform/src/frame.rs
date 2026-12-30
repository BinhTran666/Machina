//! Length-prefixed binary framing with strict pre-allocation size checks.

use crate::error::TransportError;
use serde::{Serialize, de::DeserializeOwned};
use std::io::ErrorKind;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

pub const DEFAULT_MAX_FRAME_BYTES: usize = 256 * 1024;
pub const HANDSHAKE_MAX_FRAME_BYTES: usize = 4 * 1024;

pub async fn read_frame<R: AsyncRead + Unpin>(
    reader: &mut R,
    max_bytes: usize,
) -> Result<Vec<u8>, TransportError> {
    let mut len_buf = [0u8; 4];
    match reader.read_exact(&mut len_buf).await {
        Ok(_) => {}
        Err(err) if is_disconnect(&err) => return Err(TransportError::Disconnected),
        Err(_) => return Err(TransportError::Io),
    }
    let raw_len = u32::from_be_bytes(len_buf);
    if raw_len == 0 {
        return Err(TransportError::InvalidFrame);
    }
    let len = usize::try_from(raw_len).map_err(|_| TransportError::FrameTooLarge)?;
    if len > max_bytes {
        return Err(TransportError::FrameTooLarge);
    }
    let mut payload = vec![0u8; len];
    match reader.read_exact(&mut payload).await {
        Ok(_) => Ok(payload),
        Err(err) if is_disconnect(&err) => Err(TransportError::Disconnected),
        Err(_) => Err(TransportError::Io),
    }
}

pub async fn write_frame<W: AsyncWrite + Unpin>(
    writer: &mut W,
    payload: &[u8],
    max_bytes: usize,
) -> Result<(), TransportError> {
    if payload.is_empty() {
        return Err(TransportError::InvalidFrame);
    }
    if payload.len() > max_bytes {
        return Err(TransportError::FrameTooLarge);
    }
    let len = u32::try_from(payload.len()).map_err(|_| TransportError::FrameTooLarge)?;
    writer
        .write_all(&len.to_be_bytes())
        .await
        .map_err(map_write_err)?;
    writer.write_all(payload).await.map_err(map_write_err)?;
    writer.flush().await.map_err(map_write_err)
}

pub async fn read_json_frame<R: AsyncRead + Unpin, T: DeserializeOwned>(
    reader: &mut R,
    max_bytes: usize,
) -> Result<T, TransportError> {
    let raw = read_frame(reader, max_bytes).await?;
    serde_json::from_slice(&raw).map_err(|_| TransportError::InvalidFrame)
}

pub async fn write_json_frame<W: AsyncWrite + Unpin, T: Serialize>(
    writer: &mut W,
    value: &T,
    max_bytes: usize,
) -> Result<(), TransportError> {
    let raw = serde_json::to_vec(value).map_err(|_| TransportError::InvalidFrame)?;
    write_frame(writer, &raw, max_bytes).await
}

fn is_disconnect(err: &std::io::Error) -> bool {
    matches!(
        err.kind(),
        ErrorKind::UnexpectedEof
            | ErrorKind::ConnectionReset
            | ErrorKind::ConnectionAborted
            | ErrorKind::BrokenPipe
            | ErrorKind::NotConnected
    )
}

fn map_write_err(err: std::io::Error) -> TransportError {
    if is_disconnect(&err) {
        TransportError::Disconnected
    } else {
        TransportError::Io
    }
}
