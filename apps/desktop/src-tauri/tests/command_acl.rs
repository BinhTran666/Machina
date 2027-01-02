use machina_desktop_tauri::{HostBridgeState, RemoteHostBridge, build_app};
use machina_ipc_protocol::{
    CatalogQuery, CatalogReply, CommandFrame, EventFrame, HostSessionSnapshot, PROTOCOL_VERSION,
    ProtocolVersion, SessionError, SessionScope, ShellInfo,
};
use machina_platform::{
    AuthSecret, CancelNextPayload, ClientRole, DEFAULT_MAX_FRAME_BYTES, DistroId, ExecutionHost,
    HandshakeConfig, LocalEndpoint, LocalListener, LocalStream, MuxConfig, PacketClient,
    PacketStatus, ResponsePacket, RpcOperation, ServerHandshakeConfig, TransportError,
    client_handshake, read_request_packet, server_handshake, write_response_packet,
};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, VecDeque},
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};
use tauri::{
    WebviewUrl, WebviewWindowBuilder,
    ipc::{CallbackFn, InvokeBody},
    webview::InvokeRequest,
};
use tokio::sync::{Notify, oneshot, watch};

const TIMEOUT: Duration = Duration::from_secs(3);

type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;

fn wsl_host(name: &str) -> Result<ExecutionHost> {
    Ok(ExecutionHost::Wsl(
        DistroId::new(name).map_err(|_| TransportError::InvalidFrame)?,
    ))
}

struct RecordedHost {
    discover_calls: AtomicUsize,
    submit_calls: AtomicUsize,
    next_calls: AtomicUsize,
    snapshot_calls: AtomicUsize,
    snapshot_scope_override: Mutex<Option<SessionScope>>,
    events: Mutex<HashMap<String, VecDeque<EventFrame>>>,
    notify: Notify,
}

impl RecordedHost {
    fn new() -> Self {
        Self {
            discover_calls: AtomicUsize::new(0),
            submit_calls: AtomicUsize::new(0),
            next_calls: AtomicUsize::new(0),
            snapshot_calls: AtomicUsize::new(0),
            snapshot_scope_override: Mutex::new(None),
            events: Mutex::new(HashMap::new()),
            notify: Notify::new(),
        }
    }

    fn push_event(&self, session: &str, event: EventFrame) {
        if let Ok(mut guard) = self.events.lock() {
            guard
                .entry(session.to_owned())
                .or_default()
                .push_back(event);
        }
        self.notify.notify_waiters();
    }
}

struct TestHostServer {
    stop_tx: watch::Sender<bool>,
    task: tokio::task::JoinHandle<()>,
    conns: Arc<Mutex<Vec<tokio::task::JoinHandle<()>>>>,
    recorder: Arc<RecordedHost>,
    endpoint: LocalEndpoint,
}

impl TestHostServer {
    async fn shutdown(self) {
        self.stop_tx.send_replace(true);
        self.task.abort();
        if self.task.await.is_err() {
            // Listener task cancelled during shutdown.
        }
        let conns = self
            .conns
            .lock()
            .map(|mut guard| std::mem::take(&mut *guard))
            .unwrap_or_default();
        for conn in conns {
            if conn.await.is_err() {
                // Connection task already aborted.
            }
        }
    }
}

fn spawn_recording_server(
    dir: &std::path::Path,
    label: &str,
    host: ExecutionHost,
    secret: AuthSecret,
) -> Result<TestHostServer> {
    let endpoint = LocalEndpoint::ephemeral(dir, label)?;
    let mut listener = LocalListener::bind(&endpoint)?;
    let recorder = Arc::new(RecordedHost::new());
    let rec_bg = Arc::clone(&recorder);
    let (stop_tx, mut stop_rx) = watch::channel(false);
    let conn_stop = stop_tx.clone();
    let conns = Arc::new(Mutex::new(Vec::new()));
    let conns_bg = Arc::clone(&conns);
    let task = tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = stop_rx.changed() => break,
                accepted = listener.accept() => {
                    let Ok(mut stream) = accepted else { break };
                    let hs = ServerHandshakeConfig {
                        protocol_version: PROTOCOL_VERSION,
                        bound_host: host.clone(),
                        server_id: "tauri-acl-srv".into(),
                        secret: secret.clone(),
                        allowed_roles: vec![ClientRole::Shell],
                        timeout: TIMEOUT,
                    };
                    if server_handshake(&mut stream, &hs).await.is_err() {
                        continue;
                    }
                    let rec = Arc::clone(&rec_bg);
                    let h = host.clone();
                    let mut rx = conn_stop.subscribe();
                    let conn = tokio::spawn(async move {
                        serve_conn(stream, h, rec, &mut rx).await;
                    });
                    if let Ok(mut guard) = conns_bg.lock() {
                        guard.push(conn);
                    }
                }
            }
        }
    });
    Ok(TestHostServer {
        stop_tx,
        task,
        conns,
        recorder,
        endpoint,
    })
}

async fn serve_conn(
    stream: LocalStream,
    host: ExecutionHost,
    rec: Arc<RecordedHost>,
    stop_rx: &mut watch::Receiver<bool>,
) {
    let (mut reader, writer) = tokio::io::split(stream);
    let writer = Arc::new(tokio::sync::Mutex::new(writer));
    let cancels: Arc<Mutex<HashMap<u64, oneshot::Sender<()>>>> =
        Arc::new(Mutex::new(HashMap::new()));
    loop {
        if *stop_rx.borrow() {
            break;
        }
        let pkt = tokio::select! {
            biased;
            _ = stop_rx.changed() => break,
            res = read_request_packet(&mut reader, DEFAULT_MAX_FRAME_BYTES) => {
                let Ok(pkt) = res else { break };
                pkt
            }
        };
        if pkt.operation == RpcOperation::CancelNext {
            if let Ok(cancel) = serde_json::from_slice::<CancelNextPayload>(&pkt.payload)
                && let Ok(mut guard) = cancels.lock()
                && let Some(tx) = guard.remove(&cancel.target_request_id)
                && tx.send(()).is_err()
            {
                // Already completed.
            }
            continue;
        }
        let rec_t = Arc::clone(&rec);
        let h = host.clone();
        let w = Arc::clone(&writer);
        let cancel_rx = if pkt.operation == RpcOperation::Next {
            let (tx, rx) = oneshot::channel();
            if let Ok(mut guard) = cancels.lock() {
                guard.insert(pkt.request_id, tx);
            }
            Some(rx)
        } else {
            None
        };
        tokio::spawn(async move {
            let resp = handle_rpc(pkt, &h, &rec_t, cancel_rx).await;
            let mut guard = w.lock().await;
            if write_response_packet(&mut *guard, &resp, DEFAULT_MAX_FRAME_BYTES)
                .await
                .is_err()
            {
                // Connection closed.
            }
        });
    }
}

async fn handle_rpc(
    pkt: machina_platform::RequestPacket,
    host: &ExecutionHost,
    rec: &Arc<RecordedHost>,
    cancel_rx: Option<oneshot::Receiver<()>>,
) -> ResponsePacket {
    match pkt.operation {
        RpcOperation::Discover => {
            rec.discover_calls.fetch_add(1, Ordering::SeqCst);
            let Ok(query) = serde_json::from_slice::<CatalogQuery>(&pkt.payload) else {
                return err_resp(pkt.request_id, host, SessionError::Invalid);
            };
            let reply = CatalogReply {
                query,
                entries: Vec::new(),
            };
            ok_resp(pkt.request_id, host, &reply)
        }
        RpcOperation::Submit => {
            rec.submit_calls.fetch_add(1, Ordering::SeqCst);
            let Ok(_cmd) = serde_json::from_slice::<CommandFrame>(&pkt.payload) else {
                return err_resp(pkt.request_id, host, SessionError::Invalid);
            };
            ok_resp(pkt.request_id, host, &())
        }
        RpcOperation::Next => {
            rec.next_calls.fetch_add(1, Ordering::SeqCst);
            let Ok(req) = serde_json::from_slice::<Value>(&pkt.payload) else {
                return err_resp(pkt.request_id, host, SessionError::Invalid);
            };
            let session = req["scope"]["sessionId"]
                .as_str()
                .unwrap_or_default()
                .to_owned();
            let (_tx, fallback) = oneshot::channel();
            let mut rx = cancel_rx.unwrap_or(fallback);
            loop {
                let notified = rec.notify.notified();
                tokio::pin!(notified);
                notified.as_mut().enable();
                if let Ok(mut guard) = rec.events.lock()
                    && let Some(queue) = guard.get_mut(&session)
                    && let Some(ev) = queue.pop_front()
                {
                    return ok_resp(pkt.request_id, host, &ev);
                }
                tokio::select! {
                    () = notified => {}
                    _ = &mut rx => return err_resp(pkt.request_id, host, SessionError::Interrupted),
                }
            }
        }
        RpcOperation::CancelNext => err_resp(pkt.request_id, host, SessionError::Invalid),
        RpcOperation::Snapshot => {
            rec.snapshot_calls.fetch_add(1, Ordering::SeqCst);
            let Ok(req) = serde_json::from_slice::<Value>(&pkt.payload) else {
                return err_resp(pkt.request_id, host, SessionError::Invalid);
            };
            let Ok(req_scope) = serde_json::from_value::<SessionScope>(req["scope"].clone()) else {
                return err_resp(pkt.request_id, host, SessionError::Invalid);
            };
            let scope = rec
                .snapshot_scope_override
                .lock()
                .ok()
                .and_then(|g| g.clone())
                .unwrap_or(req_scope);
            let snap = HostSessionSnapshot {
                protocol_version: ProtocolVersion,
                scope,
                sequence: 0,
                capabilities: Default::default(),
                model: None,
                active_turn: None,
            };
            ok_resp(pkt.request_id, host, &snap)
        }
    }
}

fn ok_resp<T: serde::Serialize>(id: u64, host: &ExecutionHost, val: &T) -> ResponsePacket {
    ResponsePacket {
        protocol_version: PROTOCOL_VERSION,
        request_id: id,
        host: host.clone(),
        status: PacketStatus::Ok,
        payload: serde_json::to_vec(val).unwrap_or_default(),
    }
}

fn err_resp(id: u64, host: &ExecutionHost, err: SessionError) -> ResponsePacket {
    ResponsePacket {
        protocol_version: PROTOCOL_VERSION,
        request_id: id,
        host: host.clone(),
        status: PacketStatus::Error,
        payload: serde_json::to_vec(&err).unwrap_or_default(),
    }
}

async fn connect_packet_client(
    ep: &LocalEndpoint,
    host: ExecutionHost,
    secret: AuthSecret,
) -> Result<Arc<PacketClient>> {
    let mut stream = LocalStream::connect(ep).await?;
    let receipt = client_handshake(
        &mut stream,
        &HandshakeConfig {
            protocol_version: PROTOCOL_VERSION,
            expected_host: host,
            secret,
            role: ClientRole::Shell,
            timeout: TIMEOUT,
        },
    )
    .await?;
    Ok(Arc::new(PacketClient::new(
        stream,
        receipt,
        MuxConfig {
            max_frame_bytes: DEFAULT_MAX_FRAME_BYTES,
            write_timeout: TIMEOUT,
            max_in_flight: 16,
        },
    )))
}

fn invoke_req(cmd: &str, url: tauri::Url, invoke_key: &str, body: Value) -> InvokeRequest {
    InvokeRequest {
        cmd: cmd.into(),
        callback: CallbackFn(0),
        error: CallbackFn(1),
        url,
        body: InvokeBody::Json(body),
        headers: Default::default(),
        invoke_key: invoke_key.to_owned(),
    }
}

fn sample_scope(host: Value, session: &str) -> Value {
    json!({
        "host": host,
        "worktreeId": "Oak/t",
        "providerId": "sample",
        "profileId": 7,
        "sessionId": session,
        "attemptId": "a1"
    })
}

struct DeniedBodies<'a> {
    query: &'a Value,
    submit: &'a Value,
    next: &'a Value,
    cancel: &'a Value,
    snapshot: &'a Value,
}

fn assert_denied_calls(
    shell: &tauri::WebviewWindow<tauri::test::MockRuntime>,
    preview: &tauri::WebviewWindow<tauri::test::MockRuntime>,
    local_url: &tauri::Url,
    bodies: &DeniedBodies<'_>,
) -> Result<()> {
    // Reach the registered link handler without launching an external application.
    let blocked = tauri::test::get_ipc_response(
        shell,
        invoke_req(
            "open_system_link",
            local_url.clone(),
            tauri::test::INVOKE_KEY,
            json!({"href":"file:///blocked"}),
        ),
    );
    assert_eq!(blocked.err(), Some(json!("Unsupported link")));

    let remote_url: tauri::Url = "https://untrusted.example/".parse()?;
    for (cmd, body) in [
        ("shell_info", json!({})),
        ("open_system_link", json!({"href":"https://example.org/"})),
        ("agent_host_discover", bodies.query.clone()),
        ("agent_host_submit", bodies.submit.clone()),
        ("agent_host_next", bodies.next.clone()),
        ("agent_host_cancel_next", bodies.cancel.clone()),
        ("agent_host_snapshot", bodies.snapshot.clone()),
    ] {
        assert!(
            tauri::test::get_ipc_response(
                preview,
                invoke_req(cmd, local_url.clone(), tauri::test::INVOKE_KEY, body)
            )
            .is_err()
        );
    }
    for (cmd, body) in [
        ("agent_host_submit", bodies.submit.clone()),
        ("agent_host_snapshot", bodies.snapshot.clone()),
    ] {
        assert!(
            tauri::test::get_ipc_response(
                shell,
                invoke_req(cmd, remote_url.clone(), tauri::test::INVOKE_KEY, body)
            )
            .is_err()
        );
    }
    for (cmd, body) in [
        ("agent_host_submit", bodies.submit.clone()),
        ("agent_host_snapshot", bodies.snapshot.clone()),
    ] {
        let (tx, rx) = std::sync::mpsc::sync_channel::<()>(1);
        shell.as_ref().clone().on_message(
            invoke_req(cmd, local_url.clone(), "wrong-invoke-key", body),
            Box::new(move |_window, _cmd, _response, _callback, _error| {
                if tx.send(()).is_err() {
                    // Receiver dropped.
                }
            }),
        );
        assert!(rx.recv_timeout(Duration::from_millis(50)).is_err());
    }
    Ok(())
}

fn sample_event(scope: &Value, seq: u32, delta: &str) -> Result<EventFrame> {
    Ok(serde_json::from_value(json!({
        "protocolVersion": 1,
        "scope": scope,
        "sequence": seq,
        "event": {
            "kind": "turn",
            "turn": { "turnId": "t1", "submissionId": "s1" },
            "update": { "kind": "text", "delta": delta }
        }
    }))?)
}

struct AuthorizedBodies {
    scope: Value,
    query: Value,
    submit: Value,
    next: Value,
}

async fn assert_authorized_shell_and_cancel(
    shell: &tauri::WebviewWindow<tauri::test::MockRuntime>,
    local_url: &tauri::Url,
    ubu_srv: &TestHostServer,
    bodies: AuthorizedBodies,
) -> Result<()> {
    let info: ShellInfo = tauri::test::get_ipc_response(
        shell,
        invoke_req(
            "shell_info",
            local_url.clone(),
            tauri::test::INVOKE_KEY,
            json!({}),
        ),
    )
    .map_err(|e| format!("{e}"))?
    .deserialize()?;
    assert_eq!(info, ShellInfo::current());

    let _ = tauri::test::get_ipc_response(
        shell,
        invoke_req(
            "agent_host_submit",
            local_url.clone(),
            tauri::test::INVOKE_KEY,
            bodies.submit,
        ),
    )
    .map_err(|e| format!("{e}"))?;
    assert_eq!(ubu_srv.recorder.submit_calls.load(Ordering::SeqCst), 1);

    let reply: CatalogReply = tauri::test::get_ipc_response(
        shell,
        invoke_req(
            "agent_host_discover",
            local_url.clone(),
            tauri::test::INVOKE_KEY,
            bodies.query,
        ),
    )
    .map_err(|e| format!("{e}"))?
    .deserialize()?;
    assert_eq!(reply.query.attempt_id.0.as_str(), "p1");

    ubu_srv
        .recorder
        .push_event("alpha", sample_event(&bodies.scope, 1, "one")?);
    ubu_srv
        .recorder
        .push_event("alpha", sample_event(&bodies.scope, 2, "two")?);
    let ev1: EventFrame = tauri::test::get_ipc_response(
        shell,
        invoke_req(
            "agent_host_next",
            local_url.clone(),
            tauri::test::INVOKE_KEY,
            bodies.next,
        ),
    )
    .map_err(|e| format!("{e}"))?
    .deserialize()?;
    let ev2: EventFrame = tauri::test::get_ipc_response(
        shell,
        invoke_req(
            "agent_host_next",
            local_url.clone(),
            tauri::test::INVOKE_KEY,
            json!({ "scope": bodies.scope, "after": 1, "requestId": "n2" }),
        ),
    )
    .map_err(|e| format!("{e}"))?
    .deserialize()?;
    assert_eq!((ev1.sequence.0.get(), ev2.sequence.0.get()), (1, 2));

    let shell_cancel = shell.clone();
    let url_bg = local_url.clone();
    let wait_thread = std::thread::spawn(move || {
        tauri::test::get_ipc_response(
            &shell_cancel,
            invoke_req(
                "agent_host_next",
                url_bg,
                tauri::test::INVOKE_KEY,
                json!({ "scope": sample_scope(json!({ "kind": "wsl", "distro": "Ubuntu" }), "slow"), "after": 0, "requestId": "cx-1" }),
            ),
        )
    });
    std::thread::sleep(Duration::from_millis(50));
    let _ = tauri::test::get_ipc_response(
        shell,
        invoke_req(
            "agent_host_cancel_next",
            local_url.clone(),
            tauri::test::INVOKE_KEY,
            json!({ "requestId": "cx-1" }),
        ),
    )
    .map_err(|e| format!("{e}"))?;
    let cancel_err = match wait_thread.join().map_err(|_| "cancel thread panicked")? {
        Ok(_) => return Err("expected cancelled next".into()),
        Err(err) => err,
    };
    assert_eq!(
        serde_json::from_value::<SessionError>(cancel_err)?,
        SessionError::Interrupted
    );
    Ok(())
}

fn assert_early_cancel(
    shell: &tauri::WebviewWindow<tauri::test::MockRuntime>,
    local_url: &tauri::Url,
    ubu_srv: &TestHostServer,
) -> Result<()> {
    let before = ubu_srv.recorder.next_calls.load(Ordering::SeqCst);
    let _ = tauri::test::get_ipc_response(
        shell,
        invoke_req(
            "agent_host_cancel_next",
            local_url.clone(),
            tauri::test::INVOKE_KEY,
            json!({ "requestId": "early-cx" }),
        ),
    )
    .map_err(|e| format!("{e}"))?;
    let early_err = match tauri::test::get_ipc_response(
        shell,
        invoke_req(
            "agent_host_next",
            local_url.clone(),
            tauri::test::INVOKE_KEY,
            json!({
                "scope": sample_scope(json!({ "kind": "wsl", "distro": "Ubuntu" }), "early"),
                "after": 0,
                "requestId": "early-cx"
            }),
        ),
    ) {
        Ok(_) => return Err("expected early-cancelled next".into()),
        Err(err) => err,
    };
    assert_eq!(
        serde_json::from_value::<SessionError>(early_err)?,
        SessionError::Interrupted
    );
    assert_eq!(ubu_srv.recorder.next_calls.load(Ordering::SeqCst), before);
    Ok(())
}

async fn assert_bad_version_and_no_windows_fallback(
    shell: &tauri::WebviewWindow<tauri::test::MockRuntime>,
    local_url: &tauri::Url,
    ubu_scope: &Value,
    ubu_srv: TestHostServer,
    win_srv: TestHostServer,
) -> Result<()> {
    let bad_err = match tauri::test::get_ipc_response(
        shell,
        invoke_req(
            "agent_host_submit",
            local_url.clone(),
            tauri::test::INVOKE_KEY,
            json!({ "frame": { "protocolVersion": 2, "scope": ubu_scope, "command": { "kind": "saveDraft", "text": "CANARY_TAURI" } } }),
        ),
    ) {
        Ok(_) => return Err("expected v2 rejection".into()),
        Err(err) => err,
    };
    assert!(!bad_err.to_string().contains("CANARY_TAURI"));

    ubu_srv.shutdown().await;
    let ubu_down = match tauri::test::get_ipc_response(
        shell,
        invoke_req(
            "agent_host_submit",
            local_url.clone(),
            tauri::test::INVOKE_KEY,
            json!({ "frame": { "protocolVersion": 1, "scope": ubu_scope, "command": { "kind": "saveDraft", "text": "after-drop" } } }),
        ),
    ) {
        Ok(_) => return Err("expected ubuntu unavailable".into()),
        Err(err) => err,
    };
    assert!(matches!(
        serde_json::from_value::<SessionError>(ubu_down)?,
        SessionError::Unavailable | SessionError::Interrupted
    ));
    let win_reply: CatalogReply = tauri::test::get_ipc_response(
        shell,
        invoke_req(
            "agent_host_discover",
            local_url.clone(),
            tauri::test::INVOKE_KEY,
            json!({
                "query": {
                    "protocolVersion": 1,
                    "host": { "kind": "windows" },
                    "worktreeId": "Oak/t",
                    "attemptId": "w1"
                }
            }),
        ),
    )
    .map_err(|e| format!("{e}"))?
    .deserialize()?;
    assert_eq!(win_reply.query.attempt_id.0.as_str(), "w1");
    assert_eq!(win_srv.recorder.discover_calls.load(Ordering::SeqCst), 1);
    assert_eq!(win_srv.recorder.submit_calls.load(Ordering::SeqCst), 0);
    win_srv.shutdown().await;
    Ok(())
}

fn assert_snapshot_acl_and_mismatch(
    shell: &tauri::WebviewWindow<tauri::test::MockRuntime>,
    local_url: &tauri::Url,
    ubu_srv: &TestHostServer,
    ubu_scope: &Value,
    snapshot_body: &Value,
) -> Result<()> {
    let snap: HostSessionSnapshot = tauri::test::get_ipc_response(
        shell,
        invoke_req(
            "agent_host_snapshot",
            local_url.clone(),
            tauri::test::INVOKE_KEY,
            snapshot_body.clone(),
        ),
    )
    .map_err(|e| format!("{e}"))?
    .deserialize()?;
    assert_eq!(snap.scope, serde_json::from_value(ubu_scope.clone())?);
    assert_eq!(ubu_srv.recorder.snapshot_calls.load(Ordering::SeqCst), 1);

    let wrong_scope: SessionScope = serde_json::from_value(sample_scope(
        json!({ "kind": "wsl", "distro": "Ubuntu" }),
        "other",
    ))?;
    if let Ok(mut guard) = ubu_srv.recorder.snapshot_scope_override.lock() {
        *guard = Some(wrong_scope);
    }
    let mismatch_err = match tauri::test::get_ipc_response(
        shell,
        invoke_req(
            "agent_host_snapshot",
            local_url.clone(),
            tauri::test::INVOKE_KEY,
            snapshot_body.clone(),
        ),
    ) {
        Ok(_) => return Err("expected stale error on mismatched snapshot scope".into()),
        Err(err) => err,
    };
    assert_eq!(
        serde_json::from_value::<SessionError>(mismatch_err)?,
        SessionError::Stale
    );
    if let Ok(mut guard) = ubu_srv.recorder.snapshot_scope_override.lock() {
        *guard = None;
    }
    Ok(())
}

#[test]
fn tauri_acl_denies_preview_remote_and_bad_key_and_allows_shell_once() -> Result<()> {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?;
    let dir = tempfile::tempdir()?;
    let secret = AuthSecret::from_bytes([0x91; 32]);
    let ubu_host = wsl_host("Ubuntu")?;
    let win_srv = rt.block_on(async {
        spawn_recording_server(dir.path(), "t-win", ExecutionHost::Windows, secret.clone())
    })?;
    let ubu_srv = rt.block_on(async {
        spawn_recording_server(dir.path(), "t-ubu", ubu_host.clone(), secret.clone())
    })?;
    let bridge = Arc::new(RemoteHostBridge::new(DEFAULT_MAX_FRAME_BYTES));
    bridge.register(
        ExecutionHost::Windows,
        rt.block_on(connect_packet_client(
            &win_srv.endpoint,
            ExecutionHost::Windows,
            secret.clone(),
        ))?,
    );
    bridge.register(
        ubu_host.clone(),
        rt.block_on(connect_packet_client(&ubu_srv.endpoint, ubu_host, secret))?,
    );

    let app = build_app(tauri::test::mock_builder(), HostBridgeState::new(bridge))
        .build(tauri::generate_context!())?;
    let shell = WebviewWindowBuilder::new(&app, "shell", WebviewUrl::default()).build()?;
    let preview = WebviewWindowBuilder::new(&app, "preview", WebviewUrl::default()).build()?;
    let local_url = shell.url()?;

    let ubu_scope = sample_scope(json!({ "kind": "wsl", "distro": "Ubuntu" }), "alpha");
    let query_body = json!({
        "query": {
            "protocolVersion": 1,
            "host": { "kind": "wsl", "distro": "Ubuntu" },
            "worktreeId": "Oak/t",
            "attemptId": "p1"
        }
    });
    let submit_body = json!({
        "frame": {
            "protocolVersion": 1,
            "scope": ubu_scope,
            "command": { "kind": "saveDraft", "text": "hello" }
        }
    });
    let next_body = json!({ "scope": ubu_scope, "after": 0, "requestId": "n1" });
    let cancel_body = json!({ "requestId": "n1" });
    let snapshot_body = json!({ "scope": ubu_scope });

    assert_denied_calls(
        &shell,
        &preview,
        &local_url,
        &DeniedBodies {
            query: &query_body,
            submit: &submit_body,
            next: &next_body,
            cancel: &cancel_body,
            snapshot: &snapshot_body,
        },
    )?;
    assert_eq!(ubu_srv.recorder.discover_calls.load(Ordering::SeqCst), 0);
    assert_eq!(ubu_srv.recorder.submit_calls.load(Ordering::SeqCst), 0);
    assert_eq!(ubu_srv.recorder.next_calls.load(Ordering::SeqCst), 0);
    assert_eq!(ubu_srv.recorder.snapshot_calls.load(Ordering::SeqCst), 0);

    assert_snapshot_acl_and_mismatch(&shell, &local_url, &ubu_srv, &ubu_scope, &snapshot_body)?;

    rt.block_on(assert_authorized_shell_and_cancel(
        &shell,
        &local_url,
        &ubu_srv,
        AuthorizedBodies {
            scope: ubu_scope.clone(),
            query: query_body,
            submit: submit_body,
            next: next_body,
        },
    ))?;

    assert_early_cancel(&shell, &local_url, &ubu_srv)?;

    rt.block_on(assert_bad_version_and_no_windows_fallback(
        &shell, &local_url, &ubu_scope, ubu_srv, win_srv,
    ))
}
