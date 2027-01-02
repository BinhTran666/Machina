//! Framed RPC packet headers and opaque payloads shared across daemon and relay.

use crate::{
    error::TransportError,
    frame::{read_frame, write_frame},
    handshake::{ExecutionHost, HostWireId},
};
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncRead, AsyncWrite};

pub const PACKET_HEADER_MAX_BYTES: usize = 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RpcOperation {
    Discover,
    Submit,
    Next,
    CancelNext,
    Snapshot,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PacketStatus {
    Ok,
    Error,
}

/// Typed payload carried by [`RpcOperation::CancelNext`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CancelNextPayload {
    pub target_request_id: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RequestPacket {
    pub protocol_version: u16,
    pub request_id: u64,
    pub host: ExecutionHost,
    pub operation: RpcOperation,
    pub payload: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResponsePacket {
    pub protocol_version: u16,
    pub request_id: u64,
    pub host: ExecutionHost,
    pub status: PacketStatus,
    pub payload: Vec<u8>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RequestHeaderWire {
    protocol_version: u16,
    request_id: u64,
    host: HostWireId,
    operation: RpcOperation,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ResponseHeaderWire {
    protocol_version: u16,
    request_id: u64,
    host: HostWireId,
    status: PacketStatus,
}

pub fn encode_request_packet(
    packet: &RequestPacket,
    max_frame_bytes: usize,
) -> Result<Vec<u8>, TransportError> {
    if packet.request_id == 0 {
        return Err(TransportError::InvalidFrame);
    }
    let header = RequestHeaderWire {
        protocol_version: packet.protocol_version,
        request_id: packet.request_id,
        host: HostWireId::from(&packet.host),
        operation: packet.operation,
    };
    encode_parts(&header, &packet.payload, max_frame_bytes)
}

pub fn decode_request_packet(
    raw: &[u8],
    max_frame_bytes: usize,
) -> Result<RequestPacket, TransportError> {
    let (header, payload): (RequestHeaderWire, Vec<u8>) = decode_parts(raw, max_frame_bytes)?;
    if header.request_id == 0 {
        return Err(TransportError::InvalidFrame);
    }
    Ok(RequestPacket {
        protocol_version: header.protocol_version,
        request_id: header.request_id,
        host: ExecutionHost::try_from(header.host)?,
        operation: header.operation,
        payload,
    })
}

pub fn encode_response_packet(
    packet: &ResponsePacket,
    max_frame_bytes: usize,
) -> Result<Vec<u8>, TransportError> {
    if packet.request_id == 0 {
        return Err(TransportError::InvalidFrame);
    }
    let header = ResponseHeaderWire {
        protocol_version: packet.protocol_version,
        request_id: packet.request_id,
        host: HostWireId::from(&packet.host),
        status: packet.status,
    };
    encode_parts(&header, &packet.payload, max_frame_bytes)
}

pub fn decode_response_packet(
    raw: &[u8],
    max_frame_bytes: usize,
) -> Result<ResponsePacket, TransportError> {
    let (header, payload): (ResponseHeaderWire, Vec<u8>) = decode_parts(raw, max_frame_bytes)?;
    if header.request_id == 0 {
        return Err(TransportError::InvalidFrame);
    }
    Ok(ResponsePacket {
        protocol_version: header.protocol_version,
        request_id: header.request_id,
        host: ExecutionHost::try_from(header.host)?,
        status: header.status,
        payload,
    })
}

pub async fn read_request_packet<R: AsyncRead + Unpin>(
    reader: &mut R,
    max_frame_bytes: usize,
) -> Result<RequestPacket, TransportError> {
    let raw = read_frame(reader, max_frame_bytes).await?;
    decode_request_packet(&raw, max_frame_bytes)
}

pub async fn write_request_packet<W: AsyncWrite + Unpin>(
    writer: &mut W,
    packet: &RequestPacket,
    max_frame_bytes: usize,
) -> Result<(), TransportError> {
    let raw = encode_request_packet(packet, max_frame_bytes)?;
    write_frame(writer, &raw, max_frame_bytes).await
}

pub async fn read_response_packet<R: AsyncRead + Unpin>(
    reader: &mut R,
    max_frame_bytes: usize,
) -> Result<ResponsePacket, TransportError> {
    let raw = read_frame(reader, max_frame_bytes).await?;
    decode_response_packet(&raw, max_frame_bytes)
}

pub async fn write_response_packet<W: AsyncWrite + Unpin>(
    writer: &mut W,
    packet: &ResponsePacket,
    max_frame_bytes: usize,
) -> Result<(), TransportError> {
    let raw = encode_response_packet(packet, max_frame_bytes)?;
    write_frame(writer, &raw, max_frame_bytes).await
}

fn encode_parts<H: Serialize>(
    header: &H,
    payload: &[u8],
    max_frame_bytes: usize,
) -> Result<Vec<u8>, TransportError> {
    let header_bytes = serde_json::to_vec(header).map_err(|_| TransportError::InvalidFrame)?;
    if header_bytes.is_empty() || header_bytes.len() > PACKET_HEADER_MAX_BYTES {
        return Err(TransportError::FrameTooLarge);
    }
    let header_len =
        u16::try_from(header_bytes.len()).map_err(|_| TransportError::FrameTooLarge)?;
    let total = 2usize
        .checked_add(header_bytes.len())
        .and_then(|n| n.checked_add(payload.len()))
        .ok_or(TransportError::FrameTooLarge)?;
    if total > max_frame_bytes {
        return Err(TransportError::FrameTooLarge);
    }
    let mut out = Vec::with_capacity(total);
    out.extend_from_slice(&header_len.to_be_bytes());
    out.extend_from_slice(&header_bytes);
    out.extend_from_slice(payload);
    Ok(out)
}

fn decode_parts<H: for<'de> Deserialize<'de>>(
    raw: &[u8],
    max_frame_bytes: usize,
) -> Result<(H, Vec<u8>), TransportError> {
    if raw.len() > max_frame_bytes {
        return Err(TransportError::FrameTooLarge);
    }
    if raw.len() < 3 {
        return Err(TransportError::InvalidFrame);
    }
    let header_len = usize::from(u16::from_be_bytes([raw[0], raw[1]]));
    if header_len == 0 || header_len > PACKET_HEADER_MAX_BYTES {
        return Err(TransportError::FrameTooLarge);
    }
    let payload_start = 2usize
        .checked_add(header_len)
        .ok_or(TransportError::InvalidFrame)?;
    if payload_start > raw.len() {
        return Err(TransportError::InvalidFrame);
    }
    let header =
        serde_json::from_slice(&raw[2..payload_start]).map_err(|_| TransportError::InvalidFrame)?;
    Ok((header, raw[payload_start..].to_vec()))
}
