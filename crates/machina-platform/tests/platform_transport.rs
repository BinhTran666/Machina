use machina_platform::{
    AuthSecret, CancelNextPayload, ClientRole, DEFAULT_MAX_FRAME_BYTES, DistroId, ExecutionHost,
    HANDSHAKE_MAX_FRAME_BYTES, HandshakeConfig, HandshakeReceipt, LocalEndpoint, LocalListener,
    LocalStream, MuxConfig, PacketClient, PacketStatus, RequestPacket, ResponsePacket,
    RpcOperation, ServerHandshakeConfig, TransportError, client_handshake, constant_time_eq,
    hmac_sha256, read_frame, read_request_packet, server_handshake, write_frame, write_json_frame,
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

#[tokio::test(flavor = "current_thread")]
async fn local_listener_rejects_duplicate_bind_and_keeps_first_listener_reachable()
-> Result<(), Box<dyn std::error::Error>> {
    let dir = tempfile::tempdir()?;
    let endpoint = LocalEndpoint::ephemeral(dir.path(), "duplock")?;
    let mut first = LocalListener::bind(&endpoint)?;

    assert_eq!(
        LocalListener::bind(&endpoint).err(),
        Some(TransportError::Io)
    );

    let accept_task = tokio::spawn(async move {
        let mut conn = first.accept().await?;
        let payload = read_frame(&mut conn, 128).await?;
        write_frame(&mut conn, &payload, 128).await?;
        drop(conn);
        Ok::<LocalListener, TransportError>(first)
    });
    let mut client = LocalStream::connect(&endpoint).await?;
    write_frame(&mut client, b"still-first", 128).await?;
    assert_eq!(read_frame(&mut client, 128).await?, b"still-first");
    drop(client);
    let first = accept_task.await??;
    drop(first);

    let rebound = LocalListener::bind(&endpoint)?;
    drop(rebound);
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
async fn mux_dropping_pending_next_releases_inflight_slot_and_sends_cancel()
-> Result<(), Box<dyn std::error::Error>> {
    let (client_io, server_io) = tokio::io::duplex(4096);
    let host = ExecutionHost::Windows;
    let client = std::sync::Arc::new(PacketClient::new(
        client_io,
        HandshakeReceipt {
            protocol_version: 1,
            host: host.clone(),
            server_id: "mux-abort".into(),
            client_role: ClientRole::Shell,
        },
        MuxConfig {
            max_frame_bytes: 4096,
            write_timeout: TIMEOUT,
            max_in_flight: 1,
        },
    ));
    let (seen_tx, seen_rx) = oneshot::channel();
    let server_task = tokio::spawn(async move {
        let (mut reader, mut writer) = tokio::io::split(server_io);
        let next_pkt = read_request_packet(&mut reader, 4096).await?;
        assert_eq!(next_pkt.operation, RpcOperation::Next);
        if seen_tx.send(()).is_err() {
            return Err(TransportError::Cancelled);
        }
        let cancel_pkt = read_request_packet(&mut reader, 4096).await?;
        assert_eq!(cancel_pkt.operation, RpcOperation::CancelNext);
        let cancel_payload: CancelNextPayload = serde_json::from_slice(&cancel_pkt.payload)
            .map_err(|_| TransportError::InvalidFrame)?;
        assert_eq!(cancel_payload.target_request_id, next_pkt.request_id);
        let discover_pkt = read_request_packet(&mut reader, 4096).await?;
        assert_eq!(discover_pkt.operation, RpcOperation::Discover);
        write_response_packet(
            &mut writer,
            &ResponsePacket {
                protocol_version: 1,
                request_id: discover_pkt.request_id,
                host,
                status: PacketStatus::Ok,
                payload: b"after-abort".to_vec(),
            },
            4096,
        )
        .await
    });

    let (_cancel_tx, cancel_rx) = oneshot::channel();
    let next_task = tokio::spawn({
        let c = std::sync::Arc::clone(&client);
        async move {
            c.request_cancellable(RpcOperation::Next, b"n".to_vec(), cancel_rx)
                .await
        }
    });
    tokio::time::timeout(TIMEOUT, seen_rx).await??;
    next_task.abort();
    assert!(next_task.await.is_err());

    let reply = tokio::time::timeout(
        TIMEOUT,
        client.request(RpcOperation::Discover, b"d".to_vec()),
    )
    .await??;
    assert_eq!(reply.payload, b"after-abort");
    drop(client);
    tokio::time::timeout(TIMEOUT, server_task).await???;
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
async fn mux_failed_reader_closes_stream_while_client_retained()
-> Result<(), Box<dyn std::error::Error>> {
    let (mut peer, client_io) = tokio::io::duplex(1024);
    let client = PacketClient::new(
        client_io,
        HandshakeReceipt {
            protocol_version: 1,
            host: ExecutionHost::Windows,
            server_id: "mux-eof".into(),
            client_role: ClientRole::Shell,
        },
        MuxConfig {
            max_frame_bytes: 1024,
            write_timeout: TIMEOUT,
            max_in_flight: 4,
        },
    );
    write_frame(&mut peer, b"invalid-packet", 1024).await?;
    let mut buf = [0u8; 16];
    let n =
        tokio::time::timeout(TIMEOUT, tokio::io::AsyncReadExt::read(&mut peer, &mut buf)).await??;
    assert_eq!(n, 0);
    assert!(client.is_closed());
    drop(client);
    Ok(())
}

#[cfg(windows)]
#[test]
fn windows_private_file_blocks_inherited_directory_read_access()
-> Result<(), Box<dyn std::error::Error>> {
    use std::process::Command;

    let root = std::env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into());
    let sys32 = std::path::PathBuf::from(root).join("System32");
    let icacls = sys32.join("icacls.exe");
    let whoami = sys32.join("whoami.exe");

    let who_out = Command::new(&whoami)
        .args(["/user", "/fo", "csv", "/nh"])
        .output()?;
    assert!(who_out.status.success());
    let who_text = String::from_utf8_lossy(&who_out.stdout);
    let (_, raw_sid) = who_text
        .trim()
        .rsplit_once(',')
        .ok_or("missing SID in whoami output")?;
    let owner_sid = raw_sid.trim().trim_matches('"');

    let dir = tempfile::tempdir()?;
    let grant_dir = Command::new(&icacls)
        .arg(dir.path())
        .args([
            "/grant",
            "*S-1-5-32-545:(OI)(CI)(R)",
            "*S-1-1-0:(OI)(CI)(R)",
        ])
        .status()?;
    assert!(grant_dir.success());

    let secret = AuthSecret::generate()?;
    let plain_path = dir.path().join("plain.hex");
    std::fs::write(&plain_path, secret.to_hex())?;
    assert_eq!(
        AuthSecret::read_private_file(&plain_path).err(),
        Some(TransportError::Unauthorized)
    );

    let private_path = dir.path().join("private.hex");
    secret.write_private_file(&private_path)?;
    assert_eq!(
        AuthSecret::read_private_file(&private_path)?.to_hex(),
        secret.to_hex()
    );

    let dump_path = dir.path().join("acl-dump.txt");
    let saved = Command::new(&icacls)
        .arg(&private_path)
        .arg("/save")
        .arg(&dump_path)
        .status()?;
    assert!(saved.success());
    let bytes = std::fs::read(&dump_path)?;
    let body = bytes.strip_prefix(&[0xff, 0xfe]).unwrap_or(&bytes);
    let (pairs, _) = body.as_chunks::<2>();
    let units: Vec<u16> = pairs
        .iter()
        .map(|chunk| u16::from_le_bytes([chunk[0], chunk[1]]))
        .collect();
    let text = String::from_utf16(&units)?;
    let sddl = text
        .lines()
        .map(str::trim)
        .nth(1)
        .ok_or("missing SDDL line")?;
    let expected_trustee = match owner_sid {
        "S-1-5-18" => "SY",
        "S-1-5-32-544" => "BA",
        "S-1-5-19" => "LS",
        "S-1-5-20" => "NS",
        sid if sid.starts_with("S-1-5-21-") && sid.ends_with("-500") => "LA",
        sid if sid.starts_with("S-1-5-21-") && sid.ends_with("-501") => "LG",
        sid => sid,
    };
    assert!(sddl.starts_with("D:P"), "expected protected DACL: {sddl}");
    assert_eq!(sddl.matches('(').count(), 1, "expected single ACE: {sddl}");
    assert!(
        sddl.contains(&format!(";;;{owner_sid})"))
            || sddl.contains(&format!(";;;{expected_trustee})")),
        "sddl={sddl}"
    );
    for forbidden in [
        ";;;WD)", ";;;BU)", ";;;AU)", ";;;BA)", ";;;SY)", ";;;LA)", ";;;LG)",
    ] {
        let allowed = format!(";;;{expected_trustee})");
        if forbidden == allowed {
            continue;
        }
        assert!(
            !sddl.contains(forbidden),
            "unexpected ACE {forbidden} in {sddl}"
        );
    }

    let weaken = Command::new(&icacls)
        .arg(&private_path)
        .args(["/grant", "*S-1-5-32-545:(R)"])
        .status()?;
    assert!(weaken.success());
    assert_eq!(
        AuthSecret::read_private_file(&private_path).err(),
        Some(TransportError::Unauthorized)
    );
    Ok(())
}

#[cfg(windows)]
#[test]
fn windows_private_file_strips_explicit_default_dacl_in_non_inheritable_dir()
-> Result<(), Box<dyn std::error::Error>> {
    use std::process::Command;

    let root = std::env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into());
    let sys32 = std::path::PathBuf::from(root).join("System32");
    let who_out = Command::new(sys32.join("whoami.exe"))
        .args(["/user", "/fo", "csv", "/nh"])
        .output()?;
    assert!(who_out.status.success());
    let who_text = String::from_utf8_lossy(&who_out.stdout);
    let (_, raw_sid) = who_text
        .trim()
        .rsplit_once(',')
        .ok_or("missing SID in whoami output")?;
    let owner_sid = raw_sid.trim().trim_matches('"');

    let dir = tempfile::tempdir()?;
    let lock_dir = Command::new(sys32.join("icacls.exe"))
        .arg(dir.path())
        .args(["/inheritance:r", "/grant:r"])
        .arg(format!("*{owner_sid}:(F)"))
        .status()?;
    assert!(lock_dir.success());

    let secret = AuthSecret::generate()?;
    let path = dir.path().join("token.hex");
    secret.write_private_file(&path)?;
    assert_eq!(
        AuthSecret::read_private_file(&path)?.to_hex(),
        secret.to_hex()
    );
    Ok(())
}

fn mux_fixture(limit: usize) -> (PacketClient, tokio::io::DuplexStream) {
    let (io, peer) = tokio::io::duplex(4096);
    let client = PacketClient::new(
        io,
        HandshakeReceipt {
            protocol_version: 1,
            host: ExecutionHost::Windows,
            server_id: "mux".into(),
            client_role: ClientRole::Shell,
        },
        MuxConfig {
            max_frame_bytes: 4096,
            write_timeout: TIMEOUT,
            max_in_flight: limit,
        },
    );
    (client, peer)
}

#[tokio::test(flavor = "current_thread")]
async fn mux_cancel_before_writer_runs() -> Result<(), Box<dyn std::error::Error>> {
    for explicit in [false, true] {
        let (client, mut peer) = mux_fixture(1);
        let (tx, rx) = oneshot::channel();
        let mut request = Box::pin(client.request_cancellable(RpcOperation::Next, vec![], rx));
        tokio::select! {
            biased;
            result = &mut request => return Err(format!("unexpected result {result:?}").into()),
            () = std::future::ready(()) => {}
        }
        if explicit {
            tx.send(()).map_err(|()| TransportError::Disconnected)?;
            assert!(matches!(request.await, Err(TransportError::Cancelled)));
        } else {
            drop(request);
        }
        let next = tokio::time::timeout(TIMEOUT, read_request_packet(&mut peer, 4096)).await??;
        assert_eq!(next.operation, RpcOperation::Next);
        let cancel = tokio::time::timeout(TIMEOUT, read_request_packet(&mut peer, 4096)).await??;
        assert_eq!(cancel.operation, RpcOperation::CancelNext);
        assert_eq!(
            serde_json::from_slice::<CancelNextPayload>(&cancel.payload)?.target_request_id,
            next.request_id
        );
    }
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn mux_wrong_host_fails_all_pending_requests() -> Result<(), Box<dyn std::error::Error>> {
    let (client, mut peer) = mux_fixture(2);
    let wrong_host = async {
        let first = read_request_packet(&mut peer, 4096).await?;
        read_request_packet(&mut peer, 4096).await?;
        write_response_packet(
            &mut peer,
            &ResponsePacket {
                protocol_version: 1,
                request_id: first.request_id,
                host: ExecutionHost::Linux,
                status: PacketStatus::Ok,
                payload: vec![],
            },
            4096,
        )
        .await
    };
    tokio::time::timeout(TIMEOUT, async {
        let (a, b, sent) = tokio::join!(
            client.request(RpcOperation::Discover, vec![]),
            client.request(RpcOperation::Next, vec![]),
            wrong_host
        );
        sent?;
        for result in [a, b] {
            assert!(matches!(result, Err(TransportError::HostMismatch)));
        }
        Ok::<_, TransportError>(())
    })
    .await??;
    Ok(())
}
