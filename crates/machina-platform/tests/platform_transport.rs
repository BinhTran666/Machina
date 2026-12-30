use machina_platform::{
    AuthSecret, CancelNextPayload, ClientRole, DEFAULT_MAX_FRAME_BYTES, DistroId, ExecutionHost,
    HANDSHAKE_MAX_FRAME_BYTES, HandshakeConfig, LocalEndpoint, LocalListener, LocalStream,
    MuxConfig, PacketClient, PacketStatus, RequestPacket, ResponsePacket, RpcOperation,
    ServerHandshakeConfig, TransportError, client_handshake, constant_time_eq, hmac_sha256,
    read_frame, read_request_packet, server_handshake, write_frame, write_json_frame,
    write_response_packet,
};
use serde_json::json;
use std::time::Duration;
use tokio::sync::oneshot;

const TIMEOUT: Duration = Duration::from_secs(3);

fn test_secret(byte: u8) -> AuthSecret {
    AuthSecret::from_bytes([byte; 32])
}

fn wsl_host(name: &str) -> Result<ExecutionHost, Box<dyn std::error::Error>> {
    Ok(ExecutionHost::Wsl(
        DistroId::new(name).map_err(|_| TransportError::InvalidFrame)?,
    ))
}

#[test]
fn hmac_sha256_matches_rfc_4231_case_2() {
    let mut key = [0u8; 32];
    key[..4].copy_from_slice(b"Jefe");
    let mac = hmac_sha256(&key, b"what do ya want for nothing?");
    let expected = [
        0x5b, 0xdc, 0xc1, 0x46, 0xbf, 0x60, 0x75, 0x4e, 0x6a, 0x04, 0x24, 0x26, 0x08, 0x95, 0x75,
        0xc7, 0x5a, 0x00, 0x3f, 0x08, 0x9d, 0x27, 0x39, 0x83, 0x9d, 0xec, 0x58, 0xb9, 0x64, 0xec,
        0x38, 0x43,
    ];
    assert!(constant_time_eq(&mac, &expected));
    let mut tampered = expected;
    tampered[31] ^= 0x01;
    assert!(!constant_time_eq(&mac, &tampered));
}

#[test]
fn secret_debug_is_redacted_and_roundtrips_via_private_file()
-> Result<(), Box<dyn std::error::Error>> {
    let secret = AuthSecret::generate()?;
    let hex = secret.to_hex();
    let dbg = format!("{secret:?}");
    assert_eq!(dbg, "AuthSecret(<redacted>)");
    assert!(!dbg.contains(&hex));

    let dir = tempfile::tempdir()?;
    let path = dir.path().join("token.hex");
    secret.write_private_file(&path)?;
    let loaded = AuthSecret::read_private_file(&path)?;
    assert_eq!(loaded.to_hex(), hex);
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
async fn frame_reader_rejects_empty_oversized_and_truncated_frames()
-> Result<(), Box<dyn std::error::Error>> {
    let (mut a, mut b) = tokio::io::duplex(256);
    tokio::io::AsyncWriteExt::write_all(&mut a, &0u32.to_be_bytes()).await?;
    assert_eq!(
        read_frame(&mut b, 64).await,
        Err(TransportError::InvalidFrame)
    );

    let (mut a, mut b) = tokio::io::duplex(256);
    tokio::io::AsyncWriteExt::write_all(&mut a, &(u32::MAX).to_be_bytes()).await?;
    assert_eq!(
        read_frame(&mut b, 64).await,
        Err(TransportError::FrameTooLarge)
    );

    let (mut a, mut b) = tokio::io::duplex(256);
    tokio::io::AsyncWriteExt::write_all(&mut a, &10u32.to_be_bytes()).await?;
    tokio::io::AsyncWriteExt::write_all(&mut a, b"abc").await?;
    drop(a);
    assert_eq!(
        read_frame(&mut b, 64).await,
        Err(TransportError::Disconnected)
    );

    let (mut a, mut b) = tokio::io::duplex(256);
    assert_eq!(
        write_frame(&mut a, &[1u8; 65], 64).await,
        Err(TransportError::FrameTooLarge)
    );
    write_frame(&mut a, b"hello", 64).await?;
    assert_eq!(read_frame(&mut b, 64).await?, b"hello");
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
async fn handshake_accepts_shell_and_rejects_bad_secret_or_preview_role()
-> Result<(), Box<dyn std::error::Error>> {
    let secret = test_secret(0xA5);
    let secret_hex = secret.to_hex();
    let ubuntu = wsl_host("Ubuntu")?;

    let (mut s, mut c) = tokio::io::duplex(4096);
    let scfg = ServerHandshakeConfig {
        protocol_version: 1,
        bound_host: ubuntu.clone(),
        server_id: "srv-1".into(),
        secret: secret.clone(),
        allowed_roles: vec![ClientRole::Shell, ClientRole::Relay],
        timeout: TIMEOUT,
    };
    let ccfg = HandshakeConfig {
        protocol_version: 1,
        expected_host: ubuntu.clone(),
        secret,
        role: ClientRole::Shell,
        timeout: TIMEOUT,
    };
    let (sr, cr) = tokio::join!(
        server_handshake(&mut s, &scfg),
        client_handshake(&mut c, &ccfg)
    );
    let sr = sr?;
    let cr = cr?;
    assert_eq!(sr.host, ubuntu);
    assert_eq!(cr.server_id, "srv-1");
    assert_eq!(sr.client_role, ClientRole::Shell);

    let (mut s, mut c) = tokio::io::duplex(4096);
    let bad_secret_cfg = HandshakeConfig {
        secret: test_secret(0x5A),
        ..ccfg
    };
    let server_task = tokio::spawn({
        let scfg = scfg.clone();
        async move { server_handshake(&mut s, &scfg).await }
    });
    let cr = client_handshake(&mut c, &bad_secret_cfg).await;
    drop(c);
    let sr = server_task.await?;
    assert_eq!(sr, Err(TransportError::AuthenticationFailed));
    assert!(matches!(
        cr,
        Err(TransportError::Disconnected | TransportError::AuthenticationFailed)
    ));
    assert!(!format!("{sr:?}").contains(&secret_hex));

    let (mut s, mut c) = tokio::io::duplex(4096);
    let server_task = tokio::spawn(async move { server_handshake(&mut s, &scfg).await });
    let _challenge = read_frame(&mut c, HANDSHAKE_MAX_FRAME_BYTES).await?;
    let preview_auth = json!({
        "protocolVersion": 1,
        "expectedHost": { "kind": "wsl", "distro": "Ubuntu" },
        "clientNonce": "00".repeat(32),
        "clientRole": "preview",
        "mac": "11".repeat(32),
    });
    write_json_frame(&mut c, &preview_auth, HANDSHAKE_MAX_FRAME_BYTES).await?;
    assert_eq!(server_task.await?, Err(TransportError::Unauthorized));
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
async fn handshake_rejects_version_host_mismatch_and_redacts_canary()
-> Result<(), Box<dyn std::error::Error>> {
    let secret = test_secret(0xA5);
    let canary = "CANARY_SECRET_TOKEN_DO_NOT_ECHO";
    let ubuntu = wsl_host("Ubuntu")?;
    let debian = wsl_host("Debian")?;
    let scfg = ServerHandshakeConfig {
        protocol_version: 1,
        bound_host: ubuntu.clone(),
        server_id: "srv-1".into(),
        secret: secret.clone(),
        allowed_roles: vec![ClientRole::Shell, ClientRole::Relay],
        timeout: TIMEOUT,
    };
    let ccfg = HandshakeConfig {
        protocol_version: 1,
        expected_host: ubuntu,
        secret,
        role: ClientRole::Shell,
        timeout: TIMEOUT,
    };

    let (mut s, mut c) = tokio::io::duplex(4096);
    let v2_cfg = HandshakeConfig {
        protocol_version: 2,
        ..ccfg.clone()
    };
    let server_task = tokio::spawn({
        let scfg = scfg.clone();
        async move { server_handshake(&mut s, &scfg).await }
    });
    let cr = client_handshake(&mut c, &v2_cfg).await;
    drop(c);
    let sr = server_task.await?;
    assert_eq!(cr, Err(TransportError::IncompatibleProtocol));
    assert!(sr.is_err());

    let (mut s, mut c) = tokio::io::duplex(4096);
    let wrong_host = HandshakeConfig {
        expected_host: debian,
        ..ccfg
    };
    let server_task = tokio::spawn({
        let scfg = scfg.clone();
        async move { server_handshake(&mut s, &scfg).await }
    });
    let cr = client_handshake(&mut c, &wrong_host).await;
    drop(c);
    let sr = server_task.await?;
    assert_eq!(cr, Err(TransportError::HostMismatch));
    assert!(sr.is_err());

    let (mut s, mut c) = tokio::io::duplex(4096);
    let server_task = tokio::spawn(async move { server_handshake(&mut s, &scfg).await });
    let _challenge = read_frame(&mut c, HANDSHAKE_MAX_FRAME_BYTES).await?;
    write_frame(&mut c, canary.as_bytes(), HANDSHAKE_MAX_FRAME_BYTES).await?;
    let bad = server_task.await?;
    assert_eq!(bad, Err(TransportError::InvalidFrame));
    let rendered = match bad {
        Ok(_) => return Err("expected invalid frame error".into()),
        Err(err) => format!("{err:?} {err}"),
    };
    assert!(!rendered.contains(canary));
    Ok(())
}

async fn run_local_test_server(
    mut listener: LocalListener,
    server_host: ExecutionHost,
    server_secret: AuthSecret,
) -> Result<(), TransportError> {
    for conn_idx in 0..2u8 {
        let mut stream = listener.accept().await?;
        let scfg = ServerHandshakeConfig {
            protocol_version: 1,
            bound_host: server_host.clone(),
            server_id: "srv-local".into(),
            secret: server_secret.clone(),
            allowed_roles: vec![ClientRole::Shell],
            timeout: TIMEOUT,
        };
        server_handshake(&mut stream, &scfg).await?;
        let (mut reader, mut writer) = tokio::io::split(stream);
        if conn_idx == 0 {
            let first: RequestPacket =
                read_request_packet(&mut reader, DEFAULT_MAX_FRAME_BYTES).await?;
            let second: RequestPacket =
                read_request_packet(&mut reader, DEFAULT_MAX_FRAME_BYTES).await?;
            assert_eq!(first.operation, RpcOperation::Next);
            assert_eq!(second.operation, RpcOperation::Submit);
            let cancel_pkt: RequestPacket =
                read_request_packet(&mut reader, DEFAULT_MAX_FRAME_BYTES).await?;
            assert_eq!(cancel_pkt.operation, RpcOperation::CancelNext);
            let cancel_payload: CancelNextPayload = serde_json::from_slice(&cancel_pkt.payload)
                .map_err(|_| TransportError::InvalidFrame)?;
            assert_eq!(cancel_payload.target_request_id, first.request_id);
            let resp = ResponsePacket {
                protocol_version: 1,
                request_id: second.request_id,
                host: server_host.clone(),
                status: PacketStatus::Ok,
                payload: b"ok".to_vec(),
            };
            write_response_packet(&mut writer, &resp, DEFAULT_MAX_FRAME_BYTES).await?;
            let _inflight = read_request_packet(&mut reader, DEFAULT_MAX_FRAME_BYTES).await?;
        } else {
            let req = read_request_packet(&mut reader, DEFAULT_MAX_FRAME_BYTES).await?;
            let resp = ResponsePacket {
                protocol_version: 1,
                request_id: req.request_id,
                host: server_host.clone(),
                status: PacketStatus::Ok,
                payload: b"reconnected".to_vec(),
            };
            write_response_packet(&mut writer, &resp, DEFAULT_MAX_FRAME_BYTES).await?;
        }
    }
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
async fn local_endpoint_supports_reconnect_and_packet_multiplex_cancellation()
-> Result<(), Box<dyn std::error::Error>> {
    let dir = tempfile::tempdir()?;
    let endpoint = LocalEndpoint::ephemeral(dir.path(), "plat")?;
    let secret = test_secret(0x42);
    let host = ExecutionHost::Windows;
    let listener = LocalListener::bind(&endpoint)?;
    let server_task = tokio::spawn(run_local_test_server(
        listener,
        host.clone(),
        secret.clone(),
    ));

    let ccfg = HandshakeConfig {
        protocol_version: 1,
        expected_host: host.clone(),
        secret: secret.clone(),
        role: ClientRole::Shell,
        timeout: TIMEOUT,
    };
    let mut stream = LocalStream::connect(&endpoint).await?;
    let receipt = client_handshake(&mut stream, &ccfg).await?;
    let client = std::sync::Arc::new(PacketClient::new(
        stream,
        receipt,
        MuxConfig {
            max_frame_bytes: DEFAULT_MAX_FRAME_BYTES,
            write_timeout: TIMEOUT,
            max_in_flight: 16,
        },
    ));

    let (cancel_tx, cancel_rx) = oneshot::channel();
    let slow = tokio::spawn({
        let c = std::sync::Arc::clone(&client);
        async move {
            c.request_cancellable(RpcOperation::Next, b"n".to_vec(), cancel_rx)
                .await
        }
    });
    tokio::time::sleep(Duration::from_millis(20)).await;
    let fast = tokio::spawn({
        let c = std::sync::Arc::clone(&client);
        async move { c.request(RpcOperation::Submit, b"s".to_vec()).await }
    });
    tokio::time::sleep(Duration::from_millis(20)).await;
    cancel_tx.send(()).map_err(|()| TransportError::Cancelled)?;
    assert_eq!(slow.await?, Err(TransportError::Cancelled));
    assert_eq!(fast.await??.payload, b"ok");
    assert_eq!(
        client.request(RpcOperation::Submit, b"lost".to_vec()).await,
        Err(TransportError::InterruptedInFlight)
    );

    let mut stream2 = LocalStream::connect(&endpoint).await?;
    let receipt2 = client_handshake(&mut stream2, &ccfg).await?;
    let client2 = PacketClient::new(
        stream2,
        receipt2,
        MuxConfig {
            max_frame_bytes: DEFAULT_MAX_FRAME_BYTES,
            write_timeout: TIMEOUT,
            max_in_flight: 16,
        },
    );
    let reply = client2
        .request(RpcOperation::Submit, b"after".to_vec())
        .await?;
    assert_eq!(reply.payload, b"reconnected");
    server_task.await??;
    Ok(())
}
