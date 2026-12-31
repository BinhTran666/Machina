use machina_daemon::{
    agent_catalog::AgentCatalog,
    transport::{
        EventHub, HostChannel, HostRouter, NextRequestPayload, TransportClient,
        TransportClientConfig, TransportServer, TransportServerConfig,
    },
};
use machina_ipc_protocol::*;
use machina_platform::{
    AuthSecret, CancelNextPayload, ClientRole, DEFAULT_MAX_FRAME_BYTES, DistroId,
    ExecutionHost as PlatformHost, HANDSHAKE_MAX_FRAME_BYTES, HandshakeConfig, LocalEndpoint,
    LocalListener, LocalStream, PacketStatus, RequestPacket, ResponsePacket, RpcOperation,
    ServerHandshakeConfig, TransportError, client_handshake, read_frame, read_request_packet,
    read_response_packet, server_handshake, write_frame, write_json_frame, write_request_packet,
    write_response_packet,
};
use serde_json::{Value, from_value, json};
use std::{
    collections::{HashMap, VecDeque},
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};
use tokio::sync::{Notify, oneshot};

const TRACE: &str = include_str!("../../../tests/compatibility/agent-sessions-v1.json");
const TIMEOUT: Duration = Duration::from_secs(3);

type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;

fn decode<T: serde::de::DeserializeOwned>(raw: Value) -> Result<T> {
    Ok(from_value(raw)?)
}

fn platform_ubuntu() -> Result<PlatformHost> {
    Ok(PlatformHost::Wsl(
        DistroId::new("Ubuntu").map_err(|_| TransportError::InvalidFrame)?,
    ))
}

fn platform_debian() -> Result<PlatformHost> {
    Ok(PlatformHost::Wsl(
        DistroId::new("Debian").map_err(|_| TransportError::InvalidFrame)?,
    ))
}

fn trace_value() -> Result<Value> {
    Ok(serde_json::from_str(TRACE)?)
}

fn sample_catalog(host: &PlatformHost) -> Result<CatalogReply> {
    let traces = trace_value()?;
    let mut reply: CatalogReply = decode(traces["catalog"].clone())?;
    reply.query.host = match host {
        PlatformHost::Windows => ExecutionHost::Windows {},
        PlatformHost::MacOS => ExecutionHost::MacOS {},
        PlatformHost::Linux => ExecutionHost::Linux {},
        PlatformHost::Wsl(d) => ExecutionHost::Wsl {
            distro: machina_ipc_protocol::DistroId(d.clone()),
        },
    };
    Ok(reply)
}

fn scope_for(
    host: ExecutionHost,
    worktree: &str,
    session: &str,
    attempt: &str,
) -> Result<SessionScope> {
    decode(json!({
        "host": host,
        "worktreeId": worktree,
        "providerId": "sample",
        "profileId": 7,
        "sessionId": session,
        "attemptId": attempt,
    }))
}

fn event_frame(scope: &SessionScope, seq: u32, delta: &str) -> Result<EventFrame> {
    decode(json!({
        "protocolVersion": 1,
        "scope": scope,
        "sequence": seq,
        "event": {
            "kind": "turn",
            "turn": { "turnId": "t1", "submissionId": "s1" },
            "update": { "kind": "text", "delta": delta },
        },
    }))
}

struct RecordingService {
    catalog: CatalogReply,
    discover_calls: AtomicUsize,
    submit_calls: AtomicUsize,
    next_calls: AtomicUsize,
    submitted: Mutex<Vec<CommandFrame>>,
    queues: Mutex<HashMap<String, VecDeque<std::result::Result<EventFrame, SessionError>>>>,
    consumed: Mutex<HashMap<String, usize>>,
    notify: Notify,
    consumed_notify: Notify,
    submit_gate: Mutex<Option<oneshot::Sender<()>>>,
    submit_release: Mutex<Option<oneshot::Receiver<()>>>,
}

impl RecordingService {
    fn new(catalog: CatalogReply) -> Self {
        Self {
            catalog,
            discover_calls: AtomicUsize::new(0),
            submit_calls: AtomicUsize::new(0),
            next_calls: AtomicUsize::new(0),
            submitted: Mutex::new(Vec::new()),
            queues: Mutex::new(HashMap::new()),
            consumed: Mutex::new(HashMap::new()),
            notify: Notify::new(),
            consumed_notify: Notify::new(),
            submit_gate: Mutex::new(None),
            submit_release: Mutex::new(None),
        }
    }

    fn next_count(&self) -> usize {
        self.next_calls.load(Ordering::SeqCst)
    }

    async fn wait_consumed(&self, scope: &SessionScope, expected: usize) {
        let key = Self::key(scope);
        loop {
            let notified = self.consumed_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            let count = self
                .consumed
                .lock()
                .ok()
                .and_then(|guard| guard.get(&key).copied())
                .unwrap_or(0);
            if count >= expected {
                return;
            }
            notified.await;
        }
    }

    fn key(scope: &SessionScope) -> String {
        format!(
            "{}:{}:{}:{}",
            scope.worktree_id.0.as_str(),
            scope.session_id.0.as_str(),
            scope.attempt_id.0.as_str(),
            scope.profile_id.0.get()
        )
    }

    fn push_event(
        &self,
        scope: &SessionScope,
        event: std::result::Result<EventFrame, SessionError>,
    ) {
        if let Ok(mut guard) = self.queues.lock() {
            guard.entry(Self::key(scope)).or_default().push_back(event);
        }
        self.notify.notify_waiters();
    }

    fn arm_submit_gate(&self) -> (oneshot::Receiver<()>, oneshot::Sender<()>) {
        let (entered_tx, entered_rx) = oneshot::channel();
        let (release_tx, release_rx) = oneshot::channel();
        if let Ok(mut g) = self.submit_gate.lock() {
            *g = Some(entered_tx);
        }
        if let Ok(mut r) = self.submit_release.lock() {
            *r = Some(release_rx);
        }
        (entered_rx, release_tx)
    }

    fn submit_count(&self) -> usize {
        self.submit_calls.load(Ordering::SeqCst)
    }
}

impl AgentCatalog for RecordingService {
    async fn discover(
        &self,
        query: CatalogQuery,
    ) -> std::result::Result<CatalogReply, SessionError> {
        self.discover_calls.fetch_add(1, Ordering::SeqCst);
        let mut reply = self.catalog.clone();
        reply.query = query;
        Ok(reply)
    }
}

impl HostChannel for RecordingService {
    async fn submit(&self, command: CommandFrame) -> std::result::Result<(), SessionError> {
        self.submit_calls.fetch_add(1, Ordering::SeqCst);
        if let Ok(mut guard) = self.submitted.lock() {
            guard.push(command);
        }
        let entered = self.submit_gate.lock().ok().and_then(|mut g| g.take());
        let release = self.submit_release.lock().ok().and_then(|mut r| r.take());
        if let Some(tx) = entered
            && tx.send(()).is_err()
        {
            // Test observer dropped early.
        }
        if let Some(rx) = release
            && rx.await.is_err()
        {
            return Err(SessionError::Interrupted);
        }
        Ok(())
    }

    async fn next(
        &self,
        scope: &SessionScope,
        _after: u32,
    ) -> std::result::Result<EventFrame, SessionError> {
        self.next_calls.fetch_add(1, Ordering::SeqCst);
        loop {
            let notified = self.notify.notified();
            if let Ok(mut guard) = self.queues.lock()
                && let Some(queue) = guard.get_mut(&Self::key(scope))
                && let Some(item) = queue.pop_front()
            {
                drop(guard);
                if let Ok(mut counts) = self.consumed.lock() {
                    let count = counts.entry(Self::key(scope)).or_insert(0);
                    *count += 1;
                }
                self.consumed_notify.notify_waiters();
                return item;
            }
            notified.await;
        }
    }
}

fn server_config(host: PlatformHost, secret: AuthSecret) -> TransportServerConfig {
    TransportServerConfig {
        bound_host: host,
        secret,
        allowed_roles: vec![ClientRole::Shell, ClientRole::Relay],
        max_frame_bytes: 4096,
        handshake_timeout: TIMEOUT,
        write_timeout: Duration::from_millis(250),
        max_connections: 16,
        max_outbound_queue: 4,
        max_in_flight_per_connection: 16,
        replay_buffer_capacity: 4,
        max_sessions: 16,
    }
}

fn client_config(
    host: PlatformHost,
    secret: AuthSecret,
    role: ClientRole,
) -> TransportClientConfig {
    TransportClientConfig {
        expected_host: host,
        secret,
        role,
        max_frame_bytes: 4096,
        handshake_timeout: TIMEOUT,
        write_timeout: Duration::from_millis(250),
        max_in_flight: 16,
    }
}

fn ok_session<T>(res: std::result::Result<T, SessionError>) -> Result<T> {
    res.map_err(|err| format!("{err:?}").into())
}

async fn connect_client(
    endpoint: LocalEndpoint,
    host: PlatformHost,
    secret: AuthSecret,
) -> Result<TransportClient> {
    ok_session(
        TransportClient::connect(endpoint, client_config(host, secret, ClientRole::Shell)).await,
    )
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ac1_rejects_unauthenticated_and_preview_clients_before_handler_invocation() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let endpoint = LocalEndpoint::ephemeral(dir.path(), "ac1")?;
    let host = platform_ubuntu()?;
    let secret = AuthSecret::from_bytes([0x11; 32]);
    let service = Arc::new(RecordingService::new(sample_catalog(&host)?));
    let handle = TransportServer::bind_local(
        endpoint.clone(),
        server_config(host.clone(), secret.clone()),
        Arc::clone(&service),
    )?;

    let scope = scope_for(
        ExecutionHost::Wsl {
            distro: machina_ipc_protocol::DistroId(
                DistroId::new("Ubuntu").map_err(|_| TransportError::InvalidFrame)?,
            ),
        },
        "Oak/a",
        "main",
        "a1",
    )?;
    let cmd: CommandFrame = decode(json!({
        "protocolVersion": 1,
        "scope": scope,
        "command": {
            "kind": "permission",
            "turn": { "turnId": "t1", "submissionId": "s1" },
            "requestId": "r1",
            "decision": "deny"
        }
    }))?;

    // 1. Raw unauthenticated client sending a mutation packet directly.
    let mut raw = LocalStream::connect(&endpoint).await?;
    let _challenge = read_frame(&mut raw, HANDSHAKE_MAX_FRAME_BYTES).await?;
    let pkt = RequestPacket {
        protocol_version: 1,
        request_id: 1,
        host: host.clone(),
        operation: RpcOperation::Submit,
        payload: serde_json::to_vec(&cmd)?,
    };
    write_request_packet(&mut raw, &pkt, DEFAULT_MAX_FRAME_BYTES).await?;
    drop(raw);

    // 2. Preview role client attempting handshake.
    let mut preview = LocalStream::connect(&endpoint).await?;
    let _challenge = read_frame(&mut preview, HANDSHAKE_MAX_FRAME_BYTES).await?;
    write_json_frame(
        &mut preview,
        &json!({
            "protocolVersion": 1,
            "expectedHost": { "kind": "wsl", "distro": "Ubuntu" },
            "clientNonce": "00".repeat(32),
            "clientRole": "preview",
            "mac": "22".repeat(32),
        }),
        HANDSHAKE_MAX_FRAME_BYTES,
    )
    .await?;
    drop(preview);

    // 3. Bad-secret client.
    let bad = TransportClient::connect(
        endpoint.clone(),
        client_config(
            host.clone(),
            AuthSecret::from_bytes([0x99; 32]),
            ClientRole::Shell,
        ),
    )
    .await;
    assert!(matches!(
        bad,
        Err(SessionError::AuthenticationRequired | SessionError::Unavailable)
    ));
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(service.submit_count(), 0);

    // 4. Authorized Shell client reaches handler.
    let client = connect_client(endpoint, host, secret).await?;
    ok_session(client.submit(cmd).await)?;
    assert_eq!(service.submit_count(), 1);
    handle.shutdown().await;
    Ok(())
}

struct RejectedCase {
    request_id: u64,
    version: u16,
    host: PlatformHost,
    payload: Vec<u8>,
    expected: SessionError,
}

async fn assert_rejected_packet(
    stream: &mut LocalStream,
    case: RejectedCase,
    canary: &str,
    secret_hex: &str,
) -> Result<()> {
    write_request_packet(
        stream,
        &RequestPacket {
            protocol_version: case.version,
            request_id: case.request_id,
            host: case.host,
            operation: RpcOperation::Submit,
            payload: case.payload,
        },
        4096,
    )
    .await?;
    let resp = read_response_packet(stream, 4096).await?;
    assert_eq!(resp.status, PacketStatus::Error);
    let text = String::from_utf8(resp.payload)?;
    assert!(!text.contains(canary));
    assert!(!text.contains(secret_hex));
    assert_eq!(serde_json::from_str::<SessionError>(&text)?, case.expected);
    Ok(())
}

async fn assert_pre_auth_rejections(
    endpoint: &LocalEndpoint,
    host: &PlatformHost,
    secret: &AuthSecret,
) -> Result<()> {
    let mut pre = LocalStream::connect(endpoint).await?;
    let _challenge = read_frame(&mut pre, HANDSHAKE_MAX_FRAME_BYTES).await?;
    let huge = vec![b'x'; HANDSHAKE_MAX_FRAME_BYTES + 64];
    match write_frame(&mut pre, &huge, HANDSHAKE_MAX_FRAME_BYTES + 128).await {
        Ok(()) => assert!(
            read_frame(&mut pre, HANDSHAKE_MAX_FRAME_BYTES)
                .await
                .is_err()
        ),
        Err(err) => assert!(matches!(
            err,
            TransportError::Disconnected | TransportError::Io
        )),
    }

    let mut ver_stream = LocalStream::connect(endpoint).await?;
    let bad_ver = client_handshake(
        &mut ver_stream,
        &HandshakeConfig {
            protocol_version: 2,
            expected_host: host.clone(),
            secret: secret.clone(),
            role: ClientRole::Shell,
            timeout: TIMEOUT,
        },
    )
    .await;
    assert_eq!(bad_ver, Err(TransportError::IncompatibleProtocol));
    Ok(())
}

async fn assert_oversized_packet_rejected(stream: &mut LocalStream) {
    let big = vec![b'z'; 4500];
    match write_frame(stream, &big, 8192).await {
        Ok(()) => assert!(read_response_packet(stream, 4096).await.is_err()),
        Err(err) => assert!(matches!(
            err,
            TransportError::Disconnected | TransportError::Io
        )),
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ac2_rejects_incompatible_malformed_oversized_and_out_of_scope_without_leaks() -> Result<()>
{
    let dir = tempfile::tempdir()?;
    let endpoint = LocalEndpoint::ephemeral(dir.path(), "ac2")?;
    let host = platform_ubuntu()?;
    let secret = AuthSecret::from_bytes([0x22; 32]);
    let secret_hex = secret.to_hex();
    let canary = "CANARY_DAEMON_PAYLOAD_SECRET_42";
    let service = Arc::new(RecordingService::new(sample_catalog(&host)?));
    let handle = TransportServer::bind_local(
        endpoint.clone(),
        server_config(host.clone(), secret.clone()),
        Arc::clone(&service),
    )?;
    assert_pre_auth_rejections(&endpoint, &host, &secret).await?;

    let mut stream = LocalStream::connect(&endpoint).await?;
    let _receipt = client_handshake(
        &mut stream,
        &HandshakeConfig {
            protocol_version: 1,
            expected_host: host.clone(),
            secret: secret.clone(),
            role: ClientRole::Shell,
            timeout: TIMEOUT,
        },
    )
    .await?;

    let scope = scope_for(
        ExecutionHost::Wsl {
            distro: machina_ipc_protocol::DistroId(
                DistroId::new("Ubuntu").map_err(|_| TransportError::InvalidFrame)?,
            ),
        },
        "Oak/a",
        "main",
        "a1",
    )?;
    let extra_cmd = serde_json::to_vec(&json!({
        "protocolVersion": 1,
        "scope": scope,
        "command": { "kind": "saveDraft", "text": canary, "bypass": true }
    }))?;
    let debian_scope = scope_for(
        ExecutionHost::Wsl {
            distro: machina_ipc_protocol::DistroId(
                DistroId::new("Debian").map_err(|_| TransportError::InvalidFrame)?,
            ),
        },
        "Oak/a",
        "main",
        "a1",
    )?;
    let inner_wrong = serde_json::to_vec(&json!({
        "protocolVersion": 1,
        "scope": debian_scope,
        "command": { "kind": "saveDraft", "text": "hi" }
    }))?;
    for case in [
        RejectedCase {
            request_id: 1,
            version: 1,
            host: host.clone(),
            payload: canary.as_bytes().to_vec(),
            expected: SessionError::Invalid,
        },
        RejectedCase {
            request_id: 2,
            version: 1,
            host: host.clone(),
            payload: extra_cmd,
            expected: SessionError::Invalid,
        },
        RejectedCase {
            request_id: 3,
            version: 1,
            host: PlatformHost::Windows,
            payload: b"{}".to_vec(),
            expected: SessionError::Stale,
        },
        RejectedCase {
            request_id: 4,
            version: 2,
            host: host.clone(),
            payload: b"{}".to_vec(),
            expected: SessionError::Unsupported,
        },
        RejectedCase {
            request_id: 5,
            version: 1,
            host: host.clone(),
            payload: inner_wrong,
            expected: SessionError::Stale,
        },
    ] {
        assert_rejected_packet(&mut stream, case, canary, &secret_hex).await?;
    }

    assert_oversized_packet_rejected(&mut stream).await;

    assert_eq!(service.submit_count(), 0);
    handle.shutdown().await;
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ac3_reconnects_with_ordered_catchup_resync_and_never_replays_inflight_mutation()
-> Result<()> {
    let dir = tempfile::tempdir()?;
    let endpoint = LocalEndpoint::ephemeral(dir.path(), "ac3")?;
    let host = platform_ubuntu()?;
    let secret = AuthSecret::from_bytes([0x33; 32]);
    let service = Arc::new(RecordingService::new(sample_catalog(&host)?));
    let handle = TransportServer::bind_local(
        endpoint.clone(),
        server_config(host.clone(), secret.clone()),
        Arc::clone(&service),
    )?;
    let scope = scope_for(
        ExecutionHost::Wsl {
            distro: machina_ipc_protocol::DistroId(
                DistroId::new("Ubuntu").map_err(|_| TransportError::InvalidFrame)?,
            ),
        },
        "Oak/a",
        "main",
        "a1",
    )?;
    let client = connect_client(endpoint, host, secret).await?;
    let first_server_id = client.server_id();

    for seq in 1..=2 {
        service.push_event(&scope, Ok(event_frame(&scope, seq, &format!("e{seq}"))?));
    }
    assert_eq!(
        ok_session(client.next(&scope, 0).await)?.sequence.0.get(),
        1
    );
    assert_eq!(
        ok_session(client.next(&scope, 1).await)?.sequence.0.get(),
        2
    );

    // Disconnect while daemon produces 3..=5, then reconnect: ordered catch-up 3, 4, 5.
    client.disconnect();
    for seq in 3..=5 {
        service.push_event(&scope, Ok(event_frame(&scope, seq, &format!("e{seq}"))?));
    }
    let outcome = ok_session(client.reconnect().await)?;
    assert!(outcome.same_server);
    assert_eq!(Some(outcome.server_id), first_server_id);
    assert_eq!(
        ok_session(client.next(&scope, 2).await)?.sequence.0.get(),
        3
    );
    assert_eq!(
        ok_session(client.next(&scope, 3).await)?.sequence.0.get(),
        4
    );
    assert_eq!(
        ok_session(client.next(&scope, 4).await)?.sequence.0.get(),
        5
    );

    // Overflow bounded replay buffer (capacity 4) -> explicit resync (Stale).
    for seq in 6..=11 {
        service.push_event(&scope, Ok(event_frame(&scope, seq, &format!("e{seq}"))?));
    }
    service.wait_consumed(&scope, 11).await;
    assert_eq!(
        ok_session(client.next(&scope, 10).await)?.sequence.0.get(),
        11
    );
    assert!(matches!(
        client.next(&scope, 5).await,
        Err(SessionError::Stale)
    ));

    // Interrupted mid-flight submit NEVER auto-replays on reconnect.
    let (entered_rx, release_tx) = service.arm_submit_gate();
    let mutation: CommandFrame = decode(json!({
        "protocolVersion": 1,
        "scope": scope,
        "command": { "kind": "saveDraft", "text": "once" }
    }))?;
    let submit_client = Arc::new(client);
    let submit_task = tokio::spawn({
        let c = Arc::clone(&submit_client);
        let m = mutation.clone();
        async move { c.submit(m).await }
    });
    entered_rx.await?;
    submit_client.disconnect();
    release_tx
        .send(())
        .map_err(|()| TransportError::Disconnected)?;
    assert_eq!(submit_task.await?, Err(SessionError::Interrupted));
    let outcome2 = ok_session(submit_client.reconnect().await)?;
    assert!(outcome2.same_server);
    assert_eq!(service.submit_count(), 1);
    handle.shutdown().await;
    Ok(())
}

async fn spawn_host_pair(
    dir: &std::path::Path,
    label: &str,
    host: PlatformHost,
    secret: AuthSecret,
    router: &HostRouter,
) -> Result<(
    Arc<RecordingService>,
    machina_daemon::transport::ServerHandle,
)> {
    let ep = LocalEndpoint::ephemeral(dir, label)?;
    let svc = Arc::new(RecordingService::new(sample_catalog(&host)?));
    let srv = TransportServer::bind_local(
        ep.clone(),
        server_config(host.clone(), secret.clone()),
        Arc::clone(&svc),
    )?;
    let client = connect_client(ep, host.clone(), secret).await?;
    router.register(host, Arc::new(client));
    Ok((svc, srv))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ac4_isolates_windows_ubuntu_debian_and_refuses_fallback_and_stale_client() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let secret = AuthSecret::from_bytes([0x44; 32]);
    let router = HostRouter::new();
    let (win_svc, win_srv) = spawn_host_pair(
        dir.path(),
        "win",
        PlatformHost::Windows,
        secret.clone(),
        &router,
    )
    .await?;
    let (ubu_svc, ubu_srv) = spawn_host_pair(
        dir.path(),
        "ubu",
        platform_ubuntu()?,
        secret.clone(),
        &router,
    )
    .await?;
    let (deb_svc, deb_srv) =
        spawn_host_pair(dir.path(), "deb", platform_debian()?, secret, &router).await?;

    let win_scope = scope_for(ExecutionHost::Windows {}, "Oak/w", "main", "a1")?;
    let ubu_scope = scope_for(
        ExecutionHost::Wsl {
            distro: machina_ipc_protocol::DistroId(
                DistroId::new("Ubuntu").map_err(|_| TransportError::InvalidFrame)?,
            ),
        },
        "Oak/u",
        "main",
        "a1",
    )?;
    let deb_scope = scope_for(
        ExecutionHost::Wsl {
            distro: machina_ipc_protocol::DistroId(
                DistroId::new("Debian").map_err(|_| TransportError::InvalidFrame)?,
            ),
        },
        "Oak/d",
        "main",
        "a1",
    )?;

    router.bind_attempt(&ubu_scope);
    let ubu_stale = scope_for(ubu_scope.host.clone(), "Oak/u", "main", "a0")?;
    let stale_cmd: CommandFrame = decode(json!({
        "protocolVersion": 1,
        "scope": ubu_stale,
        "command": { "kind": "saveDraft", "text": "stale" }
    }))?;
    assert_eq!(router.submit(stale_cmd).await, Err(SessionError::Stale));

    let ubu_perm: CommandFrame = decode(json!({
        "protocolVersion": 1,
        "scope": ubu_scope,
        "command": {
            "kind": "permission",
            "turn": { "turnId": "t1", "submissionId": "s1" },
            "requestId": "r1",
            "decision": "allowOnce"
        }
    }))?;
    ubu_srv.shutdown().await;
    assert!(matches!(
        router.submit(ubu_perm).await,
        Err(SessionError::Unavailable | SessionError::Interrupted)
    ));
    assert_eq!(win_svc.submit_count(), 0);
    assert_eq!(ubu_svc.submit_count(), 0);

    ok_session(
        router
            .submit(decode(json!({
                "protocolVersion": 1,
                "scope": win_scope,
                "command": { "kind": "saveDraft", "text": "win-ok" }
            }))?)
            .await,
    )?;
    ok_session(
        router
            .submit(decode(json!({
                "protocolVersion": 1,
                "scope": deb_scope,
                "command": { "kind": "saveDraft", "text": "deb-ok" }
            }))?)
            .await,
    )?;
    assert_eq!(win_svc.submit_count(), 1);
    assert_eq!(deb_svc.submit_count(), 1);

    win_srv.shutdown().await;
    deb_srv.shutdown().await;
    Ok(())
}

async fn assert_slow_reader_closes_on_backpressure(
    cfg: TransportServerConfig,
    host: PlatformHost,
    secret: AuthSecret,
    wire_host: ExecutionHost,
    service: Arc<RecordingService>,
) -> Result<()> {
    let (slow_srv_io, mut slow_client_io) = tokio::io::duplex(512);
    let slow_srv = tokio::spawn(TransportServer::serve_stream(
        slow_srv_io,
        cfg,
        "slow-srv".into(),
        service,
    ));
    let _receipt = client_handshake(
        &mut slow_client_io,
        &HandshakeConfig {
            protocol_version: 1,
            expected_host: host.clone(),
            secret,
            role: ClientRole::Shell,
            timeout: TIMEOUT,
        },
    )
    .await?;
    let query_bytes = serde_json::to_vec(&json!({
        "protocolVersion": 1,
        "host": wire_host,
        "worktreeId": "Oak/a",
        "attemptId": "p1"
    }))?;
    for req_id in 1..=4u64 {
        if write_request_packet(
            &mut slow_client_io,
            &RequestPacket {
                protocol_version: 1,
                request_id: req_id,
                host: host.clone(),
                operation: RpcOperation::Discover,
                payload: query_bytes.clone(),
            },
            4096,
        )
        .await
        .is_err()
        {
            break;
        }
    }
    tokio::time::timeout(TIMEOUT, slow_srv).await??;
    let mut observed_eof = false;
    for _ in 0..8 {
        match read_response_packet(&mut slow_client_io, 4096).await {
            Ok(_) => {}
            Err(TransportError::Disconnected) => {
                observed_eof = true;
                break;
            }
            Err(other) => return Err(other.into()),
        }
    }
    assert!(observed_eof, "expected stalled connection to reach EOF");
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ac5_handles_slow_readers_slow_consumers_and_cancellation_without_cross_session_loss()
-> Result<()> {
    let dir = tempfile::tempdir()?;
    let endpoint = LocalEndpoint::ephemeral(dir.path(), "ac5")?;
    let host = platform_ubuntu()?;
    let secret = AuthSecret::from_bytes([0x55; 32]);
    let service = Arc::new(RecordingService::new(sample_catalog(&host)?));
    let mut cfg = server_config(host.clone(), secret.clone());
    cfg.write_timeout = Duration::from_millis(80);
    cfg.max_outbound_queue = 2;
    let handle = TransportServer::bind_local(endpoint.clone(), cfg.clone(), Arc::clone(&service))?;

    let s_a = scope_for(
        ExecutionHost::Wsl {
            distro: machina_ipc_protocol::DistroId(
                DistroId::new("Ubuntu").map_err(|_| TransportError::InvalidFrame)?,
            ),
        },
        "Oak/a",
        "alpha",
        "a1",
    )?;
    let s_b = scope_for(s_a.host.clone(), "Oak/b", "beta", "a1")?;

    assert_slow_reader_closes_on_backpressure(
        cfg,
        host.clone(),
        secret.clone(),
        s_a.host.clone(),
        Arc::clone(&service),
    )
    .await?;

    // Healthy client cancels one session's next() while sibling session keeps delivering.
    let healthy = Arc::new(connect_client(endpoint, host, secret).await?);
    let (cancel_tx, cancel_rx) = oneshot::channel();
    let waiter_a = tokio::spawn({
        let c = Arc::clone(&healthy);
        let s = s_a.clone();
        async move { c.next_cancellable(&s, 0, cancel_rx).await }
    });
    tokio::time::sleep(Duration::from_millis(20)).await;
    cancel_tx.send(()).map_err(|()| TransportError::Cancelled)?;
    assert!(matches!(waiter_a.await?, Err(SessionError::Interrupted)));

    // Overflow slow consumer on session A without stalling session B.
    for seq in 1..=7 {
        service.push_event(&s_a, Ok(event_frame(&s_a, seq, &format!("alpha-{seq}"))?));
    }
    service.push_event(&s_b, Ok(event_frame(&s_b, 1, "beta-1")?));
    let got = ok_session(healthy.next(&s_b, 0).await)?;
    assert_eq!(got.sequence.0.get(), 1);
    assert_eq!(got.scope, s_b);
    service.wait_consumed(&s_a, 7).await;
    assert_eq!(ok_session(healthy.next(&s_a, 6).await)?.sequence.0.get(), 7);
    assert!(matches!(
        healthy.next(&s_a, 0).await,
        Err(SessionError::Stale)
    ));

    handle.shutdown().await;
    Ok(())
}

async fn hub_next(
    hub: &EventHub<RecordingService>,
    scope: &SessionScope,
    after: u32,
) -> std::result::Result<EventFrame, SessionError> {
    let (_tx, rx) = oneshot::channel();
    hub.next(scope, after, rx).await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ac5_retires_terminal_attempts_reclaiming_slot_without_evicting_live_sessions() -> Result<()>
{
    let host = platform_ubuntu()?;
    let service = Arc::new(RecordingService::new(sample_catalog(&host)?));
    let wsl_host = ExecutionHost::Wsl {
        distro: machina_ipc_protocol::DistroId(
            DistroId::new("Ubuntu").map_err(|_| TransportError::InvalidFrame)?,
        ),
    };
    let s_a = scope_for(wsl_host.clone(), "Oak/cap", "main", "a1")?;
    let s_b = scope_for(wsl_host.clone(), "Oak/cap", "main", "a2")?;
    let s_c = scope_for(wsl_host.clone(), "Oak/cap", "main", "a3")?;
    let s_d = scope_for(wsl_host.clone(), "Oak/other", "beta", "b1")?;

    // Exact coordinator repro: max_sessions = 1. A terminates -> B reclaims slot.
    let hub = EventHub::new(Arc::clone(&service), 4, 1);
    service.push_event(&s_a, Err(SessionError::Interrupted));
    assert!(matches!(
        hub_next(&hub, &s_a, 0).await,
        Err(SessionError::Interrupted)
    ));
    service.push_event(&s_b, Ok(event_frame(&s_b, 1, "b1")?));
    assert_eq!(
        ok_session(hub_next(&hub, &s_b, 0).await)?.sequence.0.get(),
        1
    );

    // Live session B is NOT evicted by C; C fails with Unavailable and B keeps delivering.
    assert!(matches!(
        hub_next(&hub, &s_c, 0).await,
        Err(SessionError::Unavailable)
    ));
    service.push_event(&s_b, Ok(event_frame(&s_b, 2, "b2")?));
    assert_eq!(
        ok_session(hub_next(&hub, &s_b, 1).await)?.sequence.0.get(),
        2
    );

    // Once B terminates, an unrelated conversation D reclaims the slot.
    service.push_event(&s_b, Err(SessionError::Interrupted));
    assert!(matches!(
        hub_next(&hub, &s_b, 2).await,
        Err(SessionError::Interrupted)
    ));
    service.push_event(&s_d, Ok(event_frame(&s_d, 1, "d1")?));
    assert_eq!(
        ok_session(hub_next(&hub, &s_d, 0).await)?.sequence.0.get(),
        1
    );
    hub.shutdown();
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ac5_retired_attempt_preserves_replay_resync_and_never_strands_waiters() -> Result<()> {
    let host = platform_ubuntu()?;
    let service = Arc::new(RecordingService::new(sample_catalog(&host)?));
    let wsl_host = ExecutionHost::Wsl {
        distro: machina_ipc_protocol::DistroId(
            DistroId::new("Ubuntu").map_err(|_| TransportError::InvalidFrame)?,
        ),
    };
    let s_a = scope_for(wsl_host.clone(), "Oak/rep", "main", "a1")?;
    let s_b = scope_for(wsl_host, "Oak/rep", "main", "a2")?;
    let hub = Arc::new(EventHub::new(Arc::clone(&service), 2, 1));
    service.push_event(&s_a, Ok(event_frame(&s_a, 1, "a1-1")?));
    service.push_event(&s_a, Ok(event_frame(&s_a, 2, "a1-2")?));
    assert_eq!(
        ok_session(hub_next(&hub, &s_a, 0).await)?.sequence.0.get(),
        1
    );
    service.push_event(&s_a, Ok(event_frame(&s_a, 3, "a1-3")?));
    // Wait for the hub's pump to buffer frame 3 (evicting frame 1) instead of
    // the service queue popping it: between those two points the hub still
    // serves frames 1 and 2, so asserting staleness there is racy.
    assert_eq!(
        ok_session(hub_next(&hub, &s_a, 2).await)?.sequence.0.get(),
        3
    );
    assert!(matches!(
        hub_next(&hub, &s_a, 0).await,
        Err(SessionError::Stale)
    ));
    assert_eq!(
        ok_session(hub_next(&hub, &s_a, 1).await)?.sequence.0.get(),
        2
    );
    assert_eq!(
        ok_session(hub_next(&hub, &s_a, 2).await)?.sequence.0.get(),
        3
    );
    let waiter = tokio::spawn({
        let h = Arc::clone(&hub);
        let s = s_a.clone();
        async move { hub_next(&h, &s, 3).await }
    });
    tokio::task::yield_now().await;
    service.push_event(&s_a, Err(SessionError::Interrupted));
    assert!(matches!(waiter.await?, Err(SessionError::Interrupted)));
    service.push_event(&s_b, Ok(event_frame(&s_b, 1, "a2-1")?));
    assert_eq!(
        ok_session(hub_next(&hub, &s_b, 0).await)?.sequence.0.get(),
        1
    );
    hub.shutdown();
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ac5_cancel_next_immediately_after_next_without_delay_cancels_reliably() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let endpoint = LocalEndpoint::ephemeral(dir.path(), "cxr")?;
    let host = platform_ubuntu()?;
    let secret = AuthSecret::from_bytes([0x58; 32]);
    let service = Arc::new(RecordingService::new(sample_catalog(&host)?));
    let handle = TransportServer::bind_local(
        endpoint.clone(),
        server_config(host.clone(), secret.clone()),
        Arc::clone(&service),
    )?;
    let wsl_host = ExecutionHost::Wsl {
        distro: machina_ipc_protocol::DistroId(
            DistroId::new("Ubuntu").map_err(|_| TransportError::InvalidFrame)?,
        ),
    };
    let s_a = scope_for(wsl_host.clone(), "Oak/cx", "alpha", "a1")?;
    let s_b = scope_for(wsl_host, "Oak/cx", "beta", "b1")?;

    let mut stream = LocalStream::connect(&endpoint).await?;
    let _receipt = client_handshake(
        &mut stream,
        &HandshakeConfig {
            protocol_version: 1,
            expected_host: host.clone(),
            secret: secret.clone(),
            role: ClientRole::Shell,
            timeout: TIMEOUT,
        },
    )
    .await?;

    let next_bytes = serde_json::to_vec(&NextRequestPayload {
        scope: s_a,
        after: 0,
    })?;
    for iter in 0..20u64 {
        let next_id = iter * 2 + 1;
        let cancel_id = iter * 2 + 2;
        write_request_packet(
            &mut stream,
            &RequestPacket {
                protocol_version: 1,
                request_id: next_id,
                host: host.clone(),
                operation: RpcOperation::Next,
                payload: next_bytes.clone(),
            },
            4096,
        )
        .await?;
        write_request_packet(
            &mut stream,
            &RequestPacket {
                protocol_version: 1,
                request_id: cancel_id,
                host: host.clone(),
                operation: RpcOperation::CancelNext,
                payload: serde_json::to_vec(&CancelNextPayload {
                    target_request_id: next_id,
                })?,
            },
            4096,
        )
        .await?;
        let resp = tokio::time::timeout(
            Duration::from_secs(1),
            read_response_packet(&mut stream, 4096),
        )
        .await??;
        assert_eq!(resp.request_id, next_id);
        assert_eq!(resp.status, PacketStatus::Error);
        assert_eq!(
            serde_json::from_slice::<SessionError>(&resp.payload)?,
            SessionError::Interrupted
        );
    }

    let healthy = connect_client(endpoint, host, secret).await?;
    service.push_event(&s_b, Ok(event_frame(&s_b, 1, "beta-ok")?));
    assert_eq!(ok_session(healthy.next(&s_b, 0).await)?.sequence.0.get(), 1);
    handle.shutdown().await;
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ac5_event_hub_rejects_next_after_shutdown_without_restarting_pump() -> Result<()> {
    let host = platform_ubuntu()?;
    let service = Arc::new(RecordingService::new(sample_catalog(&host)?));
    let hub = EventHub::new(Arc::clone(&service), 4, 4);
    let scope = scope_for(
        ExecutionHost::Wsl {
            distro: machina_ipc_protocol::DistroId(
                DistroId::new("Ubuntu").map_err(|_| TransportError::InvalidFrame)?,
            ),
        },
        "Oak/stop",
        "main",
        "a1",
    )?;
    hub.shutdown();
    let before = service.next_count();
    let res = hub_next(&hub, &scope, 0).await;
    assert!(matches!(res, Err(SessionError::Unavailable)));
    tokio::task::yield_now().await;
    assert_eq!(service.next_count(), before);
    Ok(())
}

async fn serve_identity_conn(
    mut stream: LocalStream,
    host: PlatformHost,
    secret: AuthSecret,
    server_id: String,
    catalog_template: CatalogReply,
    barrier: Option<Arc<tokio::sync::Barrier>>,
) {
    if let Some(gate) = barrier {
        gate.wait().await;
    }
    let hs = ServerHandshakeConfig {
        protocol_version: 1,
        bound_host: host.clone(),
        server_id: server_id.clone(),
        secret,
        allowed_roles: vec![ClientRole::Shell],
        timeout: TIMEOUT,
    };
    if server_handshake(&mut stream, &hs).await.is_err() {
        return;
    }
    let (mut reader, mut writer) = tokio::io::split(stream);
    while let Ok(pkt) = read_request_packet(&mut reader, 4096).await {
        if pkt.operation != RpcOperation::Discover {
            break;
        }
        let Ok(query) = serde_json::from_slice::<CatalogQuery>(&pkt.payload) else {
            break;
        };
        let mut reply = catalog_template.clone();
        reply.query = query;
        if let Some(entry) = reply.entries.first_mut()
            && let Ok(provider_id) = serde_json::from_value(json!(server_id))
        {
            entry.provider_id = provider_id;
        }
        let Ok(payload) = serde_json::to_vec(&reply) else {
            break;
        };
        if write_response_packet(
            &mut writer,
            &ResponsePacket {
                protocol_version: 1,
                request_id: pkt.request_id,
                host: host.clone(),
                status: PacketStatus::Ok,
                payload,
            },
            4096,
        )
        .await
        .is_err()
        {
            break;
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ac3_concurrent_reconnects_keep_server_id_aligned_with_live_connection() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let endpoint = LocalEndpoint::ephemeral(dir.path(), "reconn-id")?;
    let host = platform_ubuntu()?;
    let secret = AuthSecret::from_bytes([0x4d; 32]);
    let catalog = sample_catalog(&host)?;
    let query = catalog.query.clone();
    let mut listener = LocalListener::bind(&endpoint)?;
    let rounds = 10usize;
    let srv_task = tokio::spawn({
        let host = host.clone();
        let secret = secret.clone();
        async move {
            if let Ok(init_stream) = listener.accept().await {
                tokio::spawn(serve_identity_conn(
                    init_stream,
                    host.clone(),
                    secret.clone(),
                    "daemon-init".into(),
                    catalog.clone(),
                    None,
                ));
            }
            for _ in 0..rounds {
                let barrier = Arc::new(tokio::sync::Barrier::new(2));
                for id in ["daemon-alpha", "daemon-beta"] {
                    let Ok(stream) = listener.accept().await else {
                        return;
                    };
                    tokio::spawn(serve_identity_conn(
                        stream,
                        host.clone(),
                        secret.clone(),
                        id.into(),
                        catalog.clone(),
                        Some(Arc::clone(&barrier)),
                    ));
                }
            }
        }
    });

    let client = Arc::new(ok_session(
        TransportClient::connect(
            endpoint,
            TransportClientConfig {
                expected_host: host,
                secret,
                role: ClientRole::Shell,
                max_frame_bytes: 4096,
                handshake_timeout: TIMEOUT,
                write_timeout: TIMEOUT,
                max_in_flight: 4,
            },
        )
        .await,
    )?);
    for _ in 0..rounds {
        let (r1, r2) = tokio::join!(client.reconnect(), client.reconnect());
        ok_session(r1)?;
        ok_session(r2)?;
        let reply = ok_session(client.discover(query.clone()).await)?;
        assert_eq!(
            client.server_id().as_deref(),
            reply
                .entries
                .first()
                .map(|entry| entry.provider_id.0.as_str())
        );
    }
    client.disconnect();
    srv_task.abort();
    Ok(())
}

#[cfg(unix)]
#[test]
fn ac5_daemon_server_recovers_after_unix_descriptor_exhaustion() -> Result<()> {
    if std::env::var_os("MACHINA_TEST_DAEMON_EMFILE_CHILD").is_none() {
        let exe = std::env::current_exe()?;
        let status = std::process::Command::new("/bin/sh")
            .args([
                "-c",
                "ulimit -Sn 128 2>/dev/null || true; exec \"$@\"",
                "--",
            ])
            .arg(exe)
            .args([
                "--exact",
                "ac5_daemon_server_recovers_after_unix_descriptor_exhaustion",
                "--nocapture",
            ])
            .env("MACHINA_TEST_DAEMON_EMFILE_CHILD", "1")
            .status()?;
        assert!(status.success(), "EMFILE subprocess exited with {status}");
        return Ok(());
    }
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    rt.block_on(async {
        let dir = tempfile::tempdir()?;
        let endpoint = LocalEndpoint::ephemeral(dir.path(), "emfile")?;
        let host = platform_ubuntu()?;
        let secret = AuthSecret::from_bytes([0x6c; 32]);
        let catalog = sample_catalog(&host)?;
        let query = catalog.query.clone();
        let service = Arc::new(RecordingService::new(catalog));
        let handle = TransportServer::bind_local(
            endpoint.clone(),
            server_config(host.clone(), secret.clone()),
            service,
        )?;

        let mut held_files = Vec::new();
        let mut hit_emfile = false;
        for _ in 0..2048 {
            match std::fs::File::open("/dev/null") {
                Ok(file) => held_files.push(file),
                Err(err) if err.raw_os_error() == Some(24) => {
                    hit_emfile = true;
                    break;
                }
                Err(err) => return Err(err.into()),
            }
        }
        assert!(hit_emfile, "expected EMFILE while exhausting descriptors");
        drop(held_files.pop());
        let pending_dummy = std::os::unix::net::UnixStream::connect(endpoint.as_str())?;
        tokio::time::sleep(Duration::from_millis(80)).await;
        drop(pending_dummy);
        held_files.clear();

        let client = connect_client(endpoint, host, secret).await?;
        let reply = ok_session(client.discover(query).await)?;
        assert_eq!(reply.query.attempt_id.0.as_str(), "probe-1");
        handle.shutdown().await;
        Ok(())
    })
}

#[tokio::test]
async fn event_timeout_preserves_cursor_but_gap_and_interruption_end_delivery() -> Result<()> {
    let service = Arc::new(RecordingService::new(sample_catalog(
        &PlatformHost::Windows,
    )?));
    let hub = EventHub::new(Arc::clone(&service), 4, 2);
    let scope = scope_for(ExecutionHost::Windows {}, "Oak/a", "main", "a1")?;
    service.push_event(&scope, Ok(event_frame(&scope, 1, "first")?));
    service.push_event(&scope, Err(SessionError::Timeout));
    service.push_event(&scope, Ok(event_frame(&scope, 2, "second")?));
    assert_eq!(
        ok_session(hub_next(&hub, &scope, 0).await)?
            .sequence
            .0
            .get(),
        1
    );
    assert_eq!(
        ok_session(tokio::time::timeout(TIMEOUT, hub_next(&hub, &scope, 1)).await?)?
            .sequence
            .0
            .get(),
        2
    );
    service.push_event(&scope, Ok(event_frame(&scope, 4, "gap")?));
    service.push_event(&scope, Ok(event_frame(&scope, 3, "late")?));
    for _ in 0..2 {
        assert!(matches!(
            hub_next(&hub, &scope, 2).await,
            Err(SessionError::Stale)
        ));
    }
    let other = scope_for(ExecutionHost::Windows {}, "Oak/b", "other", "a1")?;
    service.push_event(&other, Err(SessionError::Interrupted));
    service.push_event(&other, Ok(event_frame(&other, 1, "late")?));
    for _ in 0..2 {
        assert!(matches!(
            hub_next(&hub, &other, 0).await,
            Err(SessionError::Interrupted)
        ));
    }
    Ok(())
}

#[tokio::test]
async fn oversized_event_requires_resync_without_disconnecting_peer_session() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let endpoint = LocalEndpoint::ephemeral(dir.path(), "oversize")?;
    let host = PlatformHost::Windows;
    let secret = AuthSecret::generate()?;
    let service = Arc::new(RecordingService::new(sample_catalog(&host)?));
    let handle = TransportServer::bind_local(
        endpoint.clone(),
        server_config(host.clone(), secret.clone()),
        Arc::clone(&service),
    )?;
    let client = connect_client(endpoint, host, secret).await?;
    let large = scope_for(ExecutionHost::Windows {}, "Oak/a", "main", "a1")?;
    let small = scope_for(ExecutionHost::Windows {}, "Oak/b", "other", "a1")?;
    service.push_event(&large, Ok(event_frame(&large, 1, &"a".repeat(5000))?));
    service.push_event(&small, Ok(event_frame(&small, 1, "ok")?));
    assert!(matches!(
        client.next(&large, 0).await,
        Err(SessionError::Stale)
    ));
    assert_eq!(
        ok_session(client.next(&small, 0).await)?.sequence.0.get(),
        1
    );
    handle.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn disconnected_submit_holds_capacity_until_completion_or_shutdown() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let endpoint = LocalEndpoint::ephemeral(dir.path(), "stalled")?;
    let host = PlatformHost::Windows;
    let secret = AuthSecret::generate()?;
    let service = Arc::new(RecordingService::new(sample_catalog(&host)?));
    let mut cfg = server_config(host.clone(), secret.clone());
    cfg.max_connections = 1;
    cfg.max_in_flight_per_connection = 1;
    let handle = TransportServer::bind_local(endpoint.clone(), cfg, Arc::clone(&service))?;
    let client = Arc::new(connect_client(endpoint.clone(), host.clone(), secret.clone()).await?);
    let (entered, mut release) = service.arm_submit_gate();
    let command = decode(json!({
        "protocolVersion": 1,
        "scope": scope_for(ExecutionHost::Windows {}, "Oak/a", "main", "a1")?,
        "command": { "kind": "saveDraft", "text": "once" }
    }))?;
    let submitter = Arc::clone(&client);
    let task = tokio::spawn(async move { submitter.submit(command).await });
    tokio::time::timeout(TIMEOUT, entered).await??;
    client.disconnect();
    assert_eq!(task.await?, Err(SessionError::Interrupted));
    assert!(connect_client(endpoint, host, secret).await.is_err());
    assert!(!release.is_closed());
    tokio::time::timeout(TIMEOUT, handle.shutdown()).await?;
    tokio::time::timeout(TIMEOUT, release.closed()).await?;
    assert_eq!(service.submit_count(), 1);
    Ok(())
}
