//! Execution-host primitives for Windows and Unix local authenticated transport.

mod auth;
mod error;
mod frame;
mod handshake;
mod io_pair;
mod local_transport;
mod mux;
mod packet;

pub use auth::{AuthSecret, constant_time_eq, hmac_sha256, random_id_hex, random_nonce};
pub use error::TransportError;
pub use frame::{
    DEFAULT_MAX_FRAME_BYTES, HANDSHAKE_MAX_FRAME_BYTES, read_frame, read_json_frame, write_frame,
    write_json_frame,
};
pub use handshake::{
    ClientRole, DistroId, ExecutionHost, HandshakeConfig, HandshakeReceipt, HostWireId,
    ServerHandshakeConfig, client_handshake, server_handshake,
};
pub use io_pair::IoPair;
pub use local_transport::{LocalEndpoint, LocalListener, LocalStream};
pub use mux::{MuxConfig, PacketClient};
pub use packet::{
    CancelNextPayload, PACKET_HEADER_MAX_BYTES, PacketStatus, RequestPacket, ResponsePacket,
    RpcOperation, decode_request_packet, decode_response_packet, encode_request_packet,
    encode_response_packet, read_request_packet, read_response_packet, write_request_packet,
    write_response_packet,
};
