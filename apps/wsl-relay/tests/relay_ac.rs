use machina_ipc_protocol::SessionError;
use machina_platform::{
    AuthSecret, ClientRole, DEFAULT_MAX_FRAME_BYTES, DistroId, ExecutionHost,
    HANDSHAKE_MAX_FRAME_BYTES, HandshakeConfig, LocalEndpoint, LocalListener, LocalStream,
    MuxConfig, PacketClient, PacketStatus, RequestPacket, ResponsePacket, RpcOperation,
    ServerHandshakeConfig, TransportError, client_handshake, read_frame, read_request_packet,
    read_response_packet, server_handshake, write_frame, write_json_frame, write_request_packet,
    write_response_packet,
};
use machina_wsl_relay::{LocalEndpointUpstream, RelayConfig, SubprocessBridgeUpstream, WslRelay};
use serde_json::{Value, json};
use std::{
    process::Command,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

const TIMEOUT: Duration = Duration::from_secs(3);

type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;

fn distro(name: &str) -> Result<DistroId> {
    Ok(DistroId::new(name).map_err(|_| TransportError::InvalidFrame)?)
}

fn wsl_host(name: &str) -> Result<ExecutionHost> {
    Ok(ExecutionHost::Wsl(distro(name)?))
}

struct UpstreamRecorder {
    calls: AtomicUsize,
    payloads: Mutex<Vec<(RpcOperation, Vec<u8>)>>,
}

impl UpstreamRecorder {
    fn new() -> Self {
        Self {
            calls: AtomicUsize::new(0),
            payloads: Mutex::new(Vec::new()),
        }
    }

    fn count(&self) -> usize {
        self.calls.load(Ordering::SeqCst)
    }

    fn take_payloads(&self) -> Vec<(RpcOperation, Vec<u8>)> {
        self.payloads
            .lock()
            .map(|mut guard| std::mem::take(&mut *guard))
            .unwrap_or_default()
    }
}

fn spawn_recording_upstream(
    endpoint: LocalEndpoint,
    host: ExecutionHost,
    secret: AuthSecret,
    allowed_roles: Vec<ClientRole>,
    recorder: Arc<UpstreamRecorder>,
) -> Result<tokio::task::JoinHandle<()>> {
    let mut listener = LocalListener::bind(&endpoint)?;
    Ok(tokio::spawn(async move {
        while let Ok(mut stream) = listener.accept().await {
            let scfg = ServerHandshakeConfig {
                protocol_version: 1,
                bound_host: host.clone(),
                server_id: "upstream-rec".into(),
                secret: secret.clone(),
                allowed_roles: allowed_roles.clone(),
                timeout: TIMEOUT,
            };
            if server_handshake(&mut stream, &scfg).await.is_err() {
                continue;
            }
            let rec = Arc::clone(&recorder);
            let h = host.clone();
            tokio::spawn(async move {
                let (mut reader, mut writer) = tokio::io::split(stream);
                while let Ok(pkt) = read_request_packet(&mut reader, DEFAULT_MAX_FRAME_BYTES).await
                {
                    rec.calls.fetch_add(1, Ordering::SeqCst);
                    if let Ok(mut guard) = rec.payloads.lock() {
                        guard.push((pkt.operation, pkt.payload.clone()));
                    }
                    let resp = ResponsePacket {
                        protocol_version: 1,
                        request_id: pkt.request_id,
                        host: h.clone(),
                        status: PacketStatus::Ok,
                        payload: pkt.payload,
                    };
                    if write_response_packet(&mut writer, &resp, DEFAULT_MAX_FRAME_BYTES)
                        .await
                        .is_err()
                    {
                        break;
                    }
                }
            });
        }
    }))
}

fn relay_cfg(
    distro_name: &str,
    client_secret: AuthSecret,
    upstream_secret: AuthSecret,
) -> Result<RelayConfig> {
    Ok(RelayConfig {
        distro: distro(distro_name)?,
        client_secret,
        upstream_secret,
        max_frame_bytes: 4096,
        handshake_timeout: TIMEOUT,
        write_timeout: Duration::from_millis(200),
        max_connections: 16,
    })
}

async fn connect_shell(
    endpoint: &LocalEndpoint,
    host: ExecutionHost,
    secret: AuthSecret,
) -> Result<LocalStream> {
    let mut stream = LocalStream::connect(endpoint).await?;
    client_handshake(
        &mut stream,
        &HandshakeConfig {
            protocol_version: 1,
            expected_host: host,
            secret,
            role: ClientRole::Shell,
            timeout: TIMEOUT,
        },
    )
    .await?;
    Ok(stream)
}

#[test]
fn cli_preserves_version_and_rejects_missing_or_invalid_distro() -> Result<()> {
    let exe = env!("CARGO_BIN_EXE_machina-wsl-relay");
    let ver = Command::new(exe).arg("--version").output()?;
    assert!(ver.status.success());
    assert_eq!(
        String::from_utf8(ver.stdout)?.trim(),
        "machina-wsl-relay 0.1.0"
    );

    let no_args = Command::new(exe).output()?;
    assert!(!no_args.status.success());

    let missing_distro = Command::new(exe)
        .args([
            "bridge",
            "--endpoint",
            "/tmp/s.sock",
            "--secret-file",
            "/tmp/t",
        ])
        .output()?;
    assert!(!missing_distro.status.success());

    let blank_distro = Command::new(exe)
        .args([
            "bridge",
            "--distro",
            " ",
            "--endpoint",
            "/tmp/s.sock",
            "--secret-file",
            "/tmp/t",
        ])
        .output()?;
    assert!(!blank_distro.status.success());
    Ok(())
}

async fn assert_preview_and_wrong_distro_rejected(
    relay_ep: &LocalEndpoint,
    client_secret: &AuthSecret,
) -> Result<()> {
    let mut preview = LocalStream::connect(relay_ep).await?;
    let _c = read_frame(&mut preview, HANDSHAKE_MAX_FRAME_BYTES).await?;
    write_json_frame(
        &mut preview,
        &json!({
            "protocolVersion": 1,
            "expectedHost": { "kind": "wsl", "distro": "Ubuntu" },
            "clientNonce": "00".repeat(32),
            "clientRole": "preview",
            "mac": "11".repeat(32),
        }),
        HANDSHAKE_MAX_FRAME_BYTES,
    )
    .await?;
    assert!(
        read_frame(&mut preview, HANDSHAKE_MAX_FRAME_BYTES)
            .await
            .is_err()
    );

    let mut wrong = LocalStream::connect(relay_ep).await?;
    let err = client_handshake(
        &mut wrong,
        &HandshakeConfig {
            protocol_version: 1,
            expected_host: wsl_host("Debian")?,
            secret: client_secret.clone(),
            role: ClientRole::Shell,
            timeout: TIMEOUT,
        },
    )
    .await;
    assert_eq!(err, Err(TransportError::HostMismatch));
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ac1_ac2_relay_rejects_unauth_preview_version_host_and_oversized_before_upstream()
-> Result<()> {
    let dir = tempfile::tempdir()?;
    let up_ep = LocalEndpoint::ephemeral(dir.path(), "up12")?;
    let relay_ep = LocalEndpoint::ephemeral(dir.path(), "rl12")?;
    let client_secret = AuthSecret::from_bytes([0x12; 32]);
    let upstream_secret = AuthSecret::from_bytes([0x34; 32]);
    let canary = "RELAY_CANARY_SECRET_TOKEN_99";
    let recorder = Arc::new(UpstreamRecorder::new());
    let up_task = spawn_recording_upstream(
        up_ep.clone(),
        wsl_host("Ubuntu")?,
        upstream_secret.clone(),
        vec![ClientRole::Relay],
        Arc::clone(&recorder),
    )?;
    let relay = WslRelay::bind_local(
        relay_ep.clone(),
        relay_cfg("Ubuntu", client_secret.clone(), upstream_secret)?,
        Arc::new(LocalEndpointUpstream::new(up_ep)),
    )?;
    assert_preview_and_wrong_distro_rejected(&relay_ep, &client_secret).await?;

    let mut stream = connect_shell(&relay_ep, wsl_host("Ubuntu")?, client_secret.clone()).await?;
    let inner_deb = save_draft_payload(
        json!({ "kind": "wsl", "distro": "Debian" }),
        "Oak/a",
        7,
        canary,
    )?;
    for (id, ver, host, payload, expected) in [
        (
            1u64,
            2u16,
            wsl_host("Ubuntu")?,
            b"{}".to_vec(),
            SessionError::Unsupported,
        ),
        (
            2,
            1,
            ExecutionHost::Windows,
            b"{}".to_vec(),
            SessionError::Stale,
        ),
        (3, 1, wsl_host("Ubuntu")?, inner_deb, SessionError::Stale),
    ] {
        write_request_packet(
            &mut stream,
            &RequestPacket {
                protocol_version: ver,
                request_id: id,
                host,
                operation: RpcOperation::Submit,
                payload,
            },
            4096,
        )
        .await?;
        let resp = read_response_packet(&mut stream, 4096).await?;
        assert_eq!(resp.status, PacketStatus::Error);
        let text = String::from_utf8(resp.payload)?;
        assert!(!text.contains(canary));
        assert!(!text.contains(&client_secret.to_hex()));
        assert_eq!(serde_json::from_str::<SessionError>(&text)?, expected);
    }

    match write_frame(&mut stream, &vec![b'x'; 4500], 8192).await {
        Ok(()) => assert!(read_response_packet(&mut stream, 4096).await.is_err()),
        Err(err) => assert!(matches!(
            err,
            TransportError::Disconnected | TransportError::Io
        )),
    }
    assert_eq!(recorder.count(), 0);
    relay.shutdown().await;
    up_task.abort();
    Ok(())
}

async fn send_submit_bytes(
    stream: &mut LocalStream,
    host: ExecutionHost,
    payload: Vec<u8>,
) -> Result<ResponsePacket> {
    write_request_packet(
        stream,
        &RequestPacket {
            protocol_version: 1,
            request_id: 1,
            host,
            operation: RpcOperation::Submit,
            payload,
        },
        4096,
    )
    .await?;
    Ok(read_response_packet(stream, 4096).await?)
}

fn save_draft_payload(
    host_json: Value,
    worktree: &str,
    profile: u32,
    text: &str,
) -> Result<Vec<u8>> {
    Ok(serde_json::to_vec(&json!({
        "protocolVersion": 1,
        "scope": {
            "host": host_json,
            "worktreeId": worktree,
            "providerId": "sample",
            "profileId": profile,
            "sessionId": "main",
            "attemptId": "a1"
        },
        "command": { "kind": "saveDraft", "text": text }
    }))?)
}

fn permission_payload(distro_name: &str) -> Result<Vec<u8>> {
    Ok(serde_json::to_vec(&json!({
        "protocolVersion": 1,
        "scope": {
            "host": { "kind": "wsl", "distro": distro_name },
            "worktreeId": "Oak/u", "providerId": "sample", "profileId": 7,
            "sessionId": "main", "attemptId": "a1"
        },
        "command": {
            "kind": "permission",
            "turn": { "turnId": "t1", "submissionId": "s1" },
            "requestId": "r1", "decision": "allowOnce"
        }
    }))?)
}

fn ubuntu_bridge_upstream(
    ubu_up: &LocalEndpoint,
    secret_file: &std::path::Path,
) -> Arc<SubprocessBridgeUpstream> {
    Arc::new(SubprocessBridgeUpstream::new(
        env!("CARGO_BIN_EXE_machina-wsl-relay").into(),
        vec![
            "bridge".into(),
            "--distro".into(),
            "Ubuntu".into(),
            "--endpoint".into(),
            ubu_up.as_str().to_owned(),
            "--secret-file".into(),
            secret_file.to_string_lossy().into_owned(),
        ],
    ))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ac4_interleaves_windows_ubuntu_subprocess_bridge_and_debian_without_fallback() -> Result<()>
{
    let dir = tempfile::tempdir()?;
    let win_ep = LocalEndpoint::ephemeral(dir.path(), "rwin")?;
    let ubu_up = LocalEndpoint::ephemeral(dir.path(), "uup")?;
    let ubu_relay_ep = LocalEndpoint::ephemeral(dir.path(), "url")?;
    let deb_up = LocalEndpoint::ephemeral(dir.path(), "dup")?;
    let deb_relay_ep = LocalEndpoint::ephemeral(dir.path(), "drl")?;
    let secret = AuthSecret::from_bytes([0x66; 32]);
    let secret_file = dir.path().join("relay-secret.hex");
    secret.write_private_file(&secret_file)?;

    let (win_rec, ubu_rec, deb_rec) = (
        Arc::new(UpstreamRecorder::new()),
        Arc::new(UpstreamRecorder::new()),
        Arc::new(UpstreamRecorder::new()),
    );
    let win_task = spawn_recording_upstream(
        win_ep.clone(),
        ExecutionHost::Windows,
        secret.clone(),
        vec![ClientRole::Shell],
        Arc::clone(&win_rec),
    )?;
    let ubu_up_task = spawn_recording_upstream(
        ubu_up.clone(),
        wsl_host("Ubuntu")?,
        secret.clone(),
        vec![ClientRole::Relay],
        Arc::clone(&ubu_rec),
    )?;
    let deb_up_task = spawn_recording_upstream(
        deb_up.clone(),
        wsl_host("Debian")?,
        secret.clone(),
        vec![ClientRole::Relay],
        Arc::clone(&deb_rec),
    )?;
    let ubu_relay = WslRelay::bind_local(
        ubu_relay_ep.clone(),
        relay_cfg("Ubuntu", secret.clone(), secret.clone())?,
        ubuntu_bridge_upstream(&ubu_up, &secret_file),
    )?;
    let deb_relay = WslRelay::bind_local(
        deb_relay_ep.clone(),
        relay_cfg("Debian", secret.clone(), secret.clone())?,
        Arc::new(LocalEndpointUpstream::new(deb_up)),
    )?;

    let mut win_cl = connect_shell(&win_ep, ExecutionHost::Windows, secret.clone()).await?;
    let mut ubu_cl = connect_shell(&ubu_relay_ep, wsl_host("Ubuntu")?, secret.clone()).await?;
    let mut deb_cl = connect_shell(&deb_relay_ep, wsl_host("Debian")?, secret).await?;

    ubu_relay.shutdown().await;
    assert!(
        send_submit_bytes(
            &mut ubu_cl,
            wsl_host("Ubuntu")?,
            permission_payload("Ubuntu")?
        )
        .await
        .is_err()
    );
    assert_eq!((ubu_rec.count(), win_rec.count()), (0, 0));

    let win_resp = send_submit_bytes(
        &mut win_cl,
        ExecutionHost::Windows,
        save_draft_payload(json!({ "kind": "windows" }), "Oak/w", 1, "win")?,
    )
    .await?;
    let deb_resp = send_submit_bytes(
        &mut deb_cl,
        wsl_host("Debian")?,
        save_draft_payload(
            json!({ "kind": "wsl", "distro": "Debian" }),
            "Oak/d",
            2,
            "deb",
        )?,
    )
    .await?;
    assert_eq!(
        (win_resp.status, deb_resp.status),
        (PacketStatus::Ok, PacketStatus::Ok)
    );
    assert_eq!((win_rec.count(), deb_rec.count()), (1, 1));

    deb_relay.shutdown().await;
    win_task.abort();
    ubu_up_task.abort();
    deb_up_task.abort();
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ac5_forwards_unknown_provider_verbatim_and_isolates_slow_reader() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let up_ep = LocalEndpoint::ephemeral(dir.path(), "up5")?;
    let relay_ep = LocalEndpoint::ephemeral(dir.path(), "rl5")?;
    let secret = AuthSecret::from_bytes([0x77; 32]);
    let recorder = Arc::new(UpstreamRecorder::new());
    let up_task = spawn_recording_upstream(
        up_ep.clone(),
        wsl_host("Ubuntu")?,
        secret.clone(),
        vec![ClientRole::Relay],
        Arc::clone(&recorder),
    )?;
    let relay = WslRelay::bind_local(
        relay_ep.clone(),
        relay_cfg("Ubuntu", secret.clone(), secret.clone())?,
        Arc::new(LocalEndpointUpstream::new(up_ep)),
    )?;

    // Slow reader stops reading; healthy client continues unaffected.
    let mut slow = connect_shell(&relay_ep, wsl_host("Ubuntu")?, secret.clone()).await?;
    let mut healthy = connect_shell(&relay_ep, wsl_host("Ubuntu")?, secret).await?;
    let unknown_provider = serde_json::to_vec(&json!({
        "protocolVersion": 1,
        "scope": {
            "host": { "kind": "wsl", "distro": "Ubuntu" },
            "worktreeId": "Oak/f",
            "providerId": "future-unregistered-provider",
            "profileId": 99,
            "sessionId": "main",
            "attemptId": "a1"
        },
        "command": {
            "kind": "start",
            "model": { "modelId": "novel-model-v9", "effort": "ultra" },
            "mcpServers": ["srv-x"]
        },
        "futureField": "preserved-verbatim"
    }))?;
    for req_id in 1..=8u64 {
        if write_request_packet(
            &mut slow,
            &RequestPacket {
                protocol_version: 1,
                request_id: req_id,
                host: wsl_host("Ubuntu")?,
                operation: RpcOperation::Submit,
                payload: unknown_provider.clone(),
            },
            4096,
        )
        .await
        .is_err()
        {
            break;
        }
    }

    write_request_packet(
        &mut healthy,
        &RequestPacket {
            protocol_version: 1,
            request_id: 42,
            host: wsl_host("Ubuntu")?,
            operation: RpcOperation::Submit,
            payload: unknown_provider.clone(),
        },
        4096,
    )
    .await?;
    let resp = read_response_packet(&mut healthy, 4096).await?;
    assert_eq!(resp.status, PacketStatus::Ok);
    assert_eq!(resp.payload, unknown_provider);
    let recorded = recorder.take_payloads();
    assert!(
        recorded
            .iter()
            .any(|(op, body)| *op == RpcOperation::Submit && body == &unknown_provider)
    );
    let decoded: Value = serde_json::from_slice(&resp.payload)?;
    assert_eq!(
        decoded["scope"]["providerId"],
        "future-unregistered-provider"
    );

    drop(slow);
    relay.shutdown().await;
    up_task.abort();
    Ok(())
}

fn spawn_gated_upstream(
    endpoint: LocalEndpoint,
    host: ExecutionHost,
    secret: AuthSecret,
    recorder: Arc<UpstreamRecorder>,
    entered_tx: Arc<Mutex<Option<tokio::sync::oneshot::Sender<()>>>>,
    release_rx: Arc<Mutex<Option<tokio::sync::oneshot::Receiver<()>>>>,
) -> Result<tokio::task::JoinHandle<()>> {
    let mut listener = LocalListener::bind(&endpoint)?;
    Ok(tokio::spawn(async move {
        while let Ok(mut stream) = listener.accept().await {
            let scfg = ServerHandshakeConfig {
                protocol_version: 1,
                bound_host: host.clone(),
                server_id: "gated-upstream".into(),
                secret: secret.clone(),
                allowed_roles: vec![ClientRole::Relay],
                timeout: TIMEOUT,
            };
            if server_handshake(&mut stream, &scfg).await.is_err() {
                continue;
            }
            let rec = Arc::clone(&recorder);
            let h = host.clone();
            let entered = Arc::clone(&entered_tx);
            let release = Arc::clone(&release_rx);
            tokio::spawn(async move {
                let (mut reader, mut writer) = tokio::io::split(stream);
                while let Ok(pkt) = read_request_packet(&mut reader, DEFAULT_MAX_FRAME_BYTES).await
                {
                    rec.calls.fetch_add(1, Ordering::SeqCst);
                    if let Some(tx) = entered.lock().ok().and_then(|mut g| g.take())
                        && tx.send(()).is_err()
                    {
                        // Observer dropped early.
                    }
                    if let Some(rx) = release.lock().ok().and_then(|mut g| g.take())
                        && rx.await.is_err()
                    {
                        break;
                    }
                    let resp = ResponsePacket {
                        protocol_version: 1,
                        request_id: pkt.request_id,
                        host: h.clone(),
                        status: PacketStatus::Ok,
                        payload: pkt.payload,
                    };
                    if write_response_packet(&mut writer, &resp, DEFAULT_MAX_FRAME_BYTES)
                        .await
                        .is_err()
                    {
                        break;
                    }
                }
            });
        }
    }))
}

fn assert_stale_event_frame_rejected() -> Result<()> {
    let bad_event: machina_ipc_protocol::EventFrame = serde_json::from_value(json!({
        "protocolVersion": 1,
        "scope": {
            "host": { "kind": "wsl", "distro": "Debian" },
            "worktreeId": "Oak/inv", "providerId": "sample", "profileId": 7,
            "sessionId": "main", "attemptId": "a1"
        },
        "sequence": 9,
        "event": { "kind": "error", "error": "stale" }
    }))?;
    let expected_scope: machina_ipc_protocol::SessionScope = serde_json::from_value(json!({
        "host": { "kind": "wsl", "distro": "Ubuntu" },
        "worktreeId": "Oak/inv", "providerId": "sample", "profileId": 7,
        "sessionId": "main", "attemptId": "a1"
    }))?;
    assert!(!bad_event.is_next(&expected_scope, 0));
    assert!(!bad_event.is_next(&expected_scope, 8));
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ac4_relay_loss_prevents_fallback_stale_cursor_and_submission_replay() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let ubu_up = LocalEndpoint::ephemeral(dir.path(), "rup-inv")?;
    let ubu_relay_ep = LocalEndpoint::ephemeral(dir.path(), "rrl-inv")?;
    let win_ep = LocalEndpoint::ephemeral(dir.path(), "rwin-inv")?;
    let secret = AuthSecret::from_bytes([0x88; 32]);
    let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
    let (release_tx, release_rx) = tokio::sync::oneshot::channel();
    let ubu_rec = Arc::new(UpstreamRecorder::new());
    let win_rec = Arc::new(UpstreamRecorder::new());

    let ubu_task = spawn_gated_upstream(
        ubu_up.clone(),
        wsl_host("Ubuntu")?,
        secret.clone(),
        Arc::clone(&ubu_rec),
        Arc::new(Mutex::new(Some(entered_tx))),
        Arc::new(Mutex::new(Some(release_rx))),
    )?;
    let win_task = spawn_recording_upstream(
        win_ep,
        ExecutionHost::Windows,
        secret.clone(),
        vec![ClientRole::Shell],
        Arc::clone(&win_rec),
    )?;
    let relay = WslRelay::bind_local(
        ubu_relay_ep.clone(),
        relay_cfg("Ubuntu", secret.clone(), secret.clone())?,
        Arc::new(LocalEndpointUpstream::new(ubu_up.clone())),
    )?;

    let mut stream = connect_shell(&ubu_relay_ep, wsl_host("Ubuntu")?, secret.clone()).await?;
    let receipt = machina_platform::HandshakeReceipt {
        protocol_version: 1,
        host: wsl_host("Ubuntu")?,
        server_id: "relay-inv".into(),
        client_role: ClientRole::Shell,
    };
    let client = Arc::new(PacketClient::new(
        stream,
        receipt,
        MuxConfig {
            max_frame_bytes: 4096,
            write_timeout: Duration::from_millis(200),
            max_in_flight: 8,
        },
    ));
    let payload = save_draft_payload(
        json!({ "kind": "wsl", "distro": "Ubuntu" }),
        "Oak/inv",
        7,
        "once-only",
    )?;
    let submit_task = tokio::spawn({
        let c = Arc::clone(&client);
        let p = payload.clone();
        async move { c.request(RpcOperation::Submit, p).await }
    });
    entered_rx.await?;
    relay.shutdown().await;
    if release_tx.send(()).is_err() {
        // Upstream exited early after relay drop.
    }
    assert_eq!(submit_task.await?, Err(TransportError::InterruptedInFlight));
    assert_eq!((ubu_rec.count(), win_rec.count()), (1, 0));

    // Reconnecting after relay restart must NOT replay the interrupted submission,
    // and stale/mismatched host frames are rejected without touching upstream or Windows.
    let relay2 = WslRelay::bind_local(
        ubu_relay_ep.clone(),
        relay_cfg("Ubuntu", secret.clone(), secret.clone())?,
        Arc::new(LocalEndpointUpstream::new(ubu_up)),
    )?;
    stream = connect_shell(&ubu_relay_ep, wsl_host("Ubuntu")?, secret).await?;
    let stale_host_resp = send_submit_bytes(
        &mut stream,
        ExecutionHost::Windows,
        save_draft_payload(json!({ "kind": "windows" }), "Oak/inv", 7, "wrong-host")?,
    )
    .await?;
    assert_eq!(stale_host_resp.status, PacketStatus::Error);
    assert_eq!(
        serde_json::from_slice::<SessionError>(&stale_host_resp.payload)?,
        SessionError::Stale
    );
    assert_eq!((ubu_rec.count(), win_rec.count()), (1, 0));

    assert_stale_event_frame_rejected()?;

    relay2.shutdown().await;
    ubu_task.abort();
    win_task.abort();
    Ok(())
}
