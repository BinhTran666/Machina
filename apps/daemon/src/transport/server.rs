//! Authenticated local RPC server wrapping an injected `HostChannel` service.

use crate::transport::{
    HostChannel,
    buffer::EventHub,
    wire::{NextRequestPayload, SnapshotRequestPayload, execution_host_matches},
};
use machina_ipc_protocol::{
    CatalogQuery, CommandFrame, PROTOCOL_VERSION, SessionCommand, SessionError, SessionScope,
};
use machina_platform::{
    AuthSecret, CancelNextPayload, ClientRole, ExecutionHost, LocalEndpoint, LocalListener,
    PacketStatus, RequestPacket, ResponsePacket, RpcOperation, ServerHandshakeConfig,
    TransportError, encode_response_packet, random_id_hex, read_request_packet, server_handshake,
    write_frame,
};
use serde::Serialize;
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncWrite},
    sync::{Semaphore, mpsc, oneshot, watch},
    task::{JoinHandle, JoinSet},
};

const ACCEPT_RETRY_DELAY: Duration = Duration::from_millis(25);

#[derive(Clone)]
pub struct TransportServerConfig {
    pub bound_host: ExecutionHost,
    pub secret: AuthSecret,
    pub allowed_roles: Vec<ClientRole>,
    pub max_frame_bytes: usize,
    pub handshake_timeout: Duration,
    pub write_timeout: Duration,
    pub max_connections: usize,
    pub max_outbound_queue: usize,
    pub max_in_flight_per_connection: usize,
    pub replay_buffer_capacity: usize,
    pub max_sessions: usize,
}

pub struct ServerHandle {
    server_id: String,
    shutdown_tx: Option<watch::Sender<bool>>,
    accept_task: Option<JoinHandle<()>>,
    hub_shutdown: Arc<dyn Fn() + Send + Sync>,
}

impl ServerHandle {
    #[must_use]
    pub fn server_id(&self) -> &str {
        &self.server_id
    }

    pub async fn shutdown(mut self) {
        (self.hub_shutdown)();
        if let Some(tx) = self.shutdown_tx.take() {
            tx.send_replace(true);
        }
        if let Some(task) = self.accept_task.take()
            && task.await.is_err()
        {
            // Accept loop was cancelled during shutdown.
        }
    }
}

impl Drop for ServerHandle {
    fn drop(&mut self) {
        (self.hub_shutdown)();
        if let Some(tx) = self.shutdown_tx.take() {
            tx.send_replace(true);
        }
        if let Some(task) = self.accept_task.take() {
            task.abort();
        }
    }
}

pub struct TransportServer;

impl TransportServer {
    pub fn bind_local<S>(
        endpoint: LocalEndpoint,
        config: TransportServerConfig,
        service: Arc<S>,
    ) -> Result<ServerHandle, TransportError>
    where
        S: HostChannel + Send + Sync + 'static,
    {
        let mut listener = LocalListener::bind(&endpoint)?;
        let server_id = random_id_hex()?;
        let hub = Arc::new(EventHub::new(
            service,
            config.replay_buffer_capacity,
            config.max_sessions,
        ));
        let hub_for_stop = Arc::clone(&hub);
        let hub_shutdown: Arc<dyn Fn() + Send + Sync> = Arc::new(move || hub_for_stop.shutdown());
        let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
        let conn_shutdown_tx = shutdown_tx.clone();
        let conn_limit = Arc::new(Semaphore::new(config.max_connections.max(1)));
        let cfg = Arc::new(config);
        let srv_id = server_id.clone();

        let accept_task = tokio::spawn(async move {
            let mut connections = JoinSet::new();
            loop {
                tokio::select! {
                    changed = shutdown_rx.changed() => {
                        if changed.is_err() || *shutdown_rx.borrow() {
                            break;
                        }
                    }
                    Some(_) = connections.join_next(), if !connections.is_empty() => {}
                    accepted = listener.accept() => {
                        match accepted {
                            Ok(stream) => {
                                let Ok(permit) = Arc::clone(&conn_limit).try_acquire_owned() else {
                                    drop(stream);
                                    continue;
                                };
                                let cfg = Arc::clone(&cfg);
                                let hub = Arc::clone(&hub);
                                let id = srv_id.clone();
                                let mut conn_stop = conn_shutdown_tx.subscribe();
                                connections.spawn(async move {
                                    let _permit = permit;
                                    Self::serve_stream_with_hub(
                                        stream,
                                        cfg,
                                        id,
                                        hub,
                                        &mut conn_stop,
                                    )
                                    .await;
                                });
                            }
                            Err(
                                TransportError::Unauthorized
                                | TransportError::AuthenticationFailed
                                | TransportError::Disconnected,
                            ) => continue,
                            Err(TransportError::TransientIo) => {
                                tokio::select! {
                                    changed = shutdown_rx.changed() => {
                                        if changed.is_err() || *shutdown_rx.borrow() {
                                            break;
                                        }
                                    }
                                    () = tokio::time::sleep(ACCEPT_RETRY_DELAY) => {}
                                }
                                continue;
                            }
                            Err(
                                TransportError::InvalidFrame
                                | TransportError::FrameTooLarge
                                | TransportError::IncompatibleProtocol
                                | TransportError::HostMismatch
                                | TransportError::InterruptedInFlight
                                | TransportError::Timeout
                                | TransportError::Io
                                | TransportError::Cancelled,
                            ) => break,
                        }
                    }
                }
            }
            conn_shutdown_tx.send_replace(true);
            while connections.join_next().await.is_some() {}
        });

        Ok(ServerHandle {
            server_id,
            shutdown_tx: Some(shutdown_tx),
            accept_task: Some(accept_task),
            hub_shutdown,
        })
    }

    pub async fn serve_stream<S, IO>(
        stream: IO,
        config: TransportServerConfig,
        server_id: String,
        service: Arc<S>,
    ) where
        S: HostChannel + Send + Sync + 'static,
        IO: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    {
        let hub = Arc::new(EventHub::new(
            service,
            config.replay_buffer_capacity,
            config.max_sessions,
        ));
        let (_tx, mut rx) = watch::channel(false);
        Self::serve_stream_with_hub(stream, Arc::new(config), server_id, hub, &mut rx).await;
    }

    async fn serve_stream_with_hub<S, IO>(
        mut stream: IO,
        config: Arc<TransportServerConfig>,
        server_id: String,
        hub: Arc<EventHub<S>>,
        server_stop: &mut watch::Receiver<bool>,
    ) where
        S: HostChannel + Send + Sync + 'static,
        IO: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    {
        if !authenticate(&mut stream, &config, server_id, server_stop).await {
            return;
        }

        let (mut reader, writer) = tokio::io::split(stream);
        let (out_tx, out_rx) = mpsc::channel::<Vec<u8>>(config.max_outbound_queue.max(1));
        let (abort_tx, mut reader_abort_rx) = watch::channel(false);
        let max_frame = config.max_frame_bytes;
        let write_timeout = config.write_timeout;
        let writer_task = spawn_writer_task(
            writer,
            out_rx,
            server_stop.clone(),
            abort_tx.clone(),
            max_frame,
            write_timeout,
        );

        let cancels: Arc<Mutex<HashMap<u64, oneshot::Sender<()>>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let in_flight = Arc::new(Semaphore::new(config.max_in_flight_per_connection.max(1)));

        let mut handlers = JoinSet::new();
        let attached = Arc::new(Mutex::new(Vec::new()));
        loop {
            // Reap between packets. Cancelling a partial frame read loses bytes.
            while handlers.try_join_next().is_some() {}
            let packet = tokio::select! {
                changed = server_stop.changed() => {
                    if changed.is_err() || *server_stop.borrow() {
                        break;
                    }
                    continue;
                }
                changed = reader_abort_rx.changed() => {
                    if changed.is_err() || *reader_abort_rx.borrow() {
                        break;
                    }
                    continue;
                }
                res = read_request_packet(&mut reader, max_frame) => {
                    let Ok(packet) = res else { break };
                    packet
                }
            };
            if packet.operation == RpcOperation::CancelNext {
                handle_cancel(&packet, &config.bound_host, &cancels);
                continue;
            }
            let Ok(permit) = Arc::clone(&in_flight).try_acquire_owned() else {
                let err_pkt =
                    error_response(packet.request_id, &config.bound_host, SessionError::Timeout);
                if send_with_timeout(&out_tx, err_pkt, max_frame, write_timeout)
                    .await
                    .is_err()
                {
                    break;
                }
                continue;
            };
            let hub = Arc::clone(&hub);
            let cfg = Arc::clone(&config);
            let out = out_tx.clone();
            let cancels = Arc::clone(&cancels);
            let cancel_rx = register_cancel_slot(&packet, &cancels);
            let task_abort_tx = abort_tx.clone();
            let task_stop = server_stop.clone();
            let request_id = packet.request_id;
            let attached = attached.clone();
            handlers.spawn(async move {
                let _permit = permit;
                let _cancel_guard = CancelCleanupGuard {
                    cancels,
                    request_id,
                    active: cancel_rx.is_some(),
                };
                if *task_stop.borrow() {
                    return;
                }
                let resp = dispatch_packet(packet, &cfg, &hub, cancel_rx, &attached).await;
                if send_with_timeout(&out, resp, max_frame, cfg.write_timeout)
                    .await
                    .is_err()
                {
                    task_abort_tx.send_replace(true);
                }
            });
        }

        drop(out_tx);
        abort_tx.send_replace(true);
        writer_task.abort();
        if let Ok(mut guard) = cancels.lock() {
            guard.clear();
        }
        drop(reader);
        drain_handlers(handlers, server_stop).await;
        hub.detach_all(&attached).await;
    }
}

async fn authenticate<IO: AsyncRead + AsyncWrite + Unpin>(
    stream: &mut IO,
    config: &TransportServerConfig,
    server_id: String,
    server_stop: &mut watch::Receiver<bool>,
) -> bool {
    if *server_stop.borrow() {
        return false;
    }
    let hs_cfg = ServerHandshakeConfig {
        protocol_version: PROTOCOL_VERSION,
        bound_host: config.bound_host.clone(),
        server_id,
        secret: config.secret.clone(),
        allowed_roles: config.allowed_roles.clone(),
        timeout: config.handshake_timeout,
    };

    tokio::select! {
        _ = server_stop.changed() => false,
        result = server_handshake(stream, &hs_cfg) => result.is_ok(),
    }
}

async fn drain_handlers(mut handlers: JoinSet<()>, server_stop: &mut watch::Receiver<bool>) {
    // Keep the connection permit until admitted writes finish, even after EOF.
    // Only server shutdown can interrupt a submit with unknown delivery.
    while !handlers.is_empty() {
        if *server_stop.borrow() {
            handlers.shutdown().await;
            break;
        }
        tokio::select! {
            _ = server_stop.changed() => {
                handlers.shutdown().await;
                break;
            }
            _ = handlers.join_next() => {}
        }
    }
}

fn register_cancel_slot(
    packet: &RequestPacket,
    cancels: &Arc<Mutex<HashMap<u64, oneshot::Sender<()>>>>,
) -> Option<oneshot::Receiver<()>> {
    if packet.operation != RpcOperation::Next {
        return None;
    }
    let (tx, rx) = oneshot::channel();
    if let Ok(mut guard) = cancels.lock() {
        guard.insert(packet.request_id, tx);
    }
    Some(rx)
}

fn spawn_writer_task<W>(
    mut writer: W,
    mut out_rx: mpsc::Receiver<Vec<u8>>,
    mut writer_stop: watch::Receiver<bool>,
    abort_tx: watch::Sender<bool>,
    max_frame: usize,
    write_timeout: Duration,
) -> JoinHandle<()>
where
    W: AsyncWrite + Unpin + Send + 'static,
{
    let mut writer_abort_rx = abort_tx.subscribe();
    tokio::spawn(async move {
        loop {
            tokio::select! {
                changed = writer_stop.changed() => {
                    if changed.is_err() || *writer_stop.borrow() {
                        break;
                    }
                }
                changed = writer_abort_rx.changed() => {
                    if changed.is_err() || *writer_abort_rx.borrow() {
                        break;
                    }
                }
                maybe_pkt = out_rx.recv() => {
                    let Some(pkt) = maybe_pkt else { break };
                    let res = tokio::time::timeout(
                        write_timeout,
                        write_frame(&mut writer, &pkt, max_frame),
                    )
                    .await;
                    if !matches!(res, Ok(Ok(()))) {
                        break;
                    }
                }
            }
        }
        abort_tx.send_replace(true);
    })
}

fn handle_cancel(
    packet: &RequestPacket,
    bound_host: &ExecutionHost,
    cancels: &Arc<Mutex<HashMap<u64, oneshot::Sender<()>>>>,
) {
    if packet.protocol_version != PROTOCOL_VERSION || packet.host != *bound_host {
        return;
    }
    let Ok(payload) = serde_json::from_slice::<CancelNextPayload>(&packet.payload) else {
        return;
    };
    if let Ok(mut guard) = cancels.lock()
        && let Some(tx) = guard.remove(&payload.target_request_id)
        && tx.send(()).is_err()
    {
        // Target waiter already finished.
    }
}

struct CancelCleanupGuard {
    cancels: Arc<Mutex<HashMap<u64, oneshot::Sender<()>>>>,
    request_id: u64,
    active: bool,
}

impl Drop for CancelCleanupGuard {
    fn drop(&mut self) {
        if self.active
            && let Ok(mut guard) = self.cancels.lock()
        {
            guard.remove(&self.request_id);
        }
    }
}

async fn dispatch_packet<S>(
    packet: RequestPacket,
    config: &TransportServerConfig,
    hub: &Arc<EventHub<S>>,
    cancel_rx: Option<oneshot::Receiver<()>>,
    attached: &Mutex<Vec<SessionScope>>,
) -> ResponsePacket
where
    S: HostChannel + Send + Sync + 'static,
{
    if packet.protocol_version != PROTOCOL_VERSION {
        return error_response(
            packet.request_id,
            &config.bound_host,
            SessionError::Unsupported,
        );
    }
    if packet.host != config.bound_host {
        return error_response(packet.request_id, &config.bound_host, SessionError::Stale);
    }

    match packet.operation {
        RpcOperation::Discover => {
            let Ok(query) = serde_json::from_slice::<CatalogQuery>(&packet.payload) else {
                return error_response(
                    packet.request_id,
                    &config.bound_host,
                    SessionError::Invalid,
                );
            };
            if !execution_host_matches(&query.host, &config.bound_host) {
                return error_response(packet.request_id, &config.bound_host, SessionError::Stale);
            }
            match hub_discover(hub, query).await {
                Ok(reply) => ok_response(packet.request_id, &config.bound_host, &reply),
                Err(err) => error_response(packet.request_id, &config.bound_host, err),
            }
        }
        RpcOperation::Submit => {
            let Ok(command) = serde_json::from_slice::<CommandFrame>(&packet.payload) else {
                return error_response(
                    packet.request_id,
                    &config.bound_host,
                    SessionError::Invalid,
                );
            };
            if !execution_host_matches(&command.scope.host, &config.bound_host) {
                return error_response(packet.request_id, &config.bound_host, SessionError::Stale);
            }
            match hub_submit(hub, command, attached).await {
                Ok(()) => ok_response(packet.request_id, &config.bound_host, &()),
                Err(err) => error_response(packet.request_id, &config.bound_host, err),
            }
        }
        RpcOperation::Next => {
            let Ok(req) = serde_json::from_slice::<NextRequestPayload>(&packet.payload) else {
                return error_response(
                    packet.request_id,
                    &config.bound_host,
                    SessionError::Invalid,
                );
            };
            if !execution_host_matches(&req.scope.host, &config.bound_host) {
                return error_response(packet.request_id, &config.bound_host, SessionError::Stale);
            }
            if hub.owns_attachments() && !attached.lock().is_ok_and(|a| a.contains(&req.scope)) {
                return error_response(packet.request_id, &config.bound_host, SessionError::Stale);
            }
            let (_fallback_tx, fallback_rx) = oneshot::channel();
            let rx = cancel_rx.unwrap_or(fallback_rx);
            match hub.next(&req.scope, req.after, rx).await {
                Ok(_)
                    if hub.owns_attachments()
                        && !attached.lock().is_ok_and(|a| a.contains(&req.scope)) =>
                {
                    error_response(packet.request_id, &config.bound_host, SessionError::Stale)
                }
                Ok(frame) => ok_response(packet.request_id, &config.bound_host, &frame),
                Err(err) => error_response(packet.request_id, &config.bound_host, err),
            }
        }
        RpcOperation::CancelNext => {
            error_response(packet.request_id, &config.bound_host, SessionError::Invalid)
        }
        RpcOperation::Snapshot => {
            dispatch_snapshot(packet.request_id, &packet.payload, config, hub, attached).await
        }
    }
}

async fn dispatch_snapshot<S>(
    request_id: u64,
    payload: &[u8],
    config: &TransportServerConfig,
    hub: &EventHub<S>,
    attached: &Mutex<Vec<SessionScope>>,
) -> ResponsePacket
where
    S: HostChannel + Send + Sync + 'static,
{
    let Ok(req) = serde_json::from_slice::<SnapshotRequestPayload>(payload) else {
        return error_response(request_id, &config.bound_host, SessionError::Invalid);
    };
    if !execution_host_matches(&req.scope.host, &config.bound_host) {
        return error_response(request_id, &config.bound_host, SessionError::Stale);
    }
    if hub.owns_attachments() && !attached.lock().is_ok_and(|a| a.contains(&req.scope)) {
        return error_response(request_id, &config.bound_host, SessionError::Stale);
    }
    match hub.snapshot(&req.scope).await {
        Ok(snapshot)
            if snapshot.scope != req.scope
                || (hub.owns_attachments()
                    && !attached.lock().is_ok_and(|a| a.contains(&req.scope))) =>
        {
            error_response(request_id, &config.bound_host, SessionError::Stale)
        }
        Ok(snapshot) => ok_response(request_id, &config.bound_host, &snapshot),
        Err(err) => error_response(request_id, &config.bound_host, err),
    }
}

async fn hub_discover<S>(
    hub: &EventHub<S>,
    query: CatalogQuery,
) -> Result<machina_ipc_protocol::CatalogReply, SessionError>
where
    S: HostChannel + Send + Sync + 'static,
{
    hub.discover(query).await
}

async fn hub_submit<S>(
    hub: &EventHub<S>,
    command: CommandFrame,
    attached: &Mutex<Vec<SessionScope>>,
) -> Result<(), SessionError>
where
    S: HostChannel + Send + Sync + 'static,
{
    if !hub.owns_attachments() {
        return hub.submit(command).await;
    }
    let scope = command.scope.clone();
    let conversation = machina_domain::session::SessionScope::from(&scope).conversation;
    let previous = attached
        .lock()
        .map_err(|_| SessionError::Unavailable)?
        .iter()
        .find(|old| machina_domain::session::SessionScope::from(*old).conversation == conversation)
        .cloned();
    match (&command.command, previous) {
        (SessionCommand::Resume { .. }, Some(old)) => {
            // Never detach to make room for a reload. That would let another
            // authenticated client claim the writer between the two operations.
            hub.resume_attached(&old, command).await?;
            let mut scopes = attached.lock().map_err(|_| SessionError::Unavailable)?;
            *scopes
                .iter_mut()
                .find(|s| **s == old)
                .ok_or(SessionError::Stale)? = scope;
        }
        (SessionCommand::Start { .. } | SessionCommand::Resume { .. }, None) => {
            hub.submit(command).await?;
            attached
                .lock()
                .map_err(|_| SessionError::Unavailable)?
                .push(scope);
        }
        (SessionCommand::Start { .. }, Some(_)) => return Err(SessionError::Conflict),
        (_, Some(old)) if old == scope => return hub.submit(command).await,
        _ => return Err(SessionError::Stale),
    }
    Ok(())
}

async fn send_with_timeout(
    out: &mpsc::Sender<Vec<u8>>,
    packet: ResponsePacket,
    max_frame: usize,
    timeout: Duration,
) -> Result<(), ()> {
    // Stale tells a reader to resync when a replay frame cannot fit the wire.
    let encoded = match encode_response_packet(&packet, max_frame) {
        Ok(bytes) => bytes,
        Err(TransportError::FrameTooLarge) => {
            let error = error_response(packet.request_id, &packet.host, SessionError::Stale);
            encode_response_packet(&error, max_frame).map_err(|_| ())?
        }
        Err(_) => return Err(()),
    };
    match tokio::time::timeout(timeout, out.send(encoded)).await {
        Ok(Ok(())) => Ok(()),
        Ok(Err(_)) | Err(_) => Err(()),
    }
}

fn ok_response<T: Serialize>(request_id: u64, host: &ExecutionHost, value: &T) -> ResponsePacket {
    match serde_json::to_vec(value) {
        Ok(payload) => ResponsePacket {
            protocol_version: PROTOCOL_VERSION,
            request_id,
            host: host.clone(),
            status: PacketStatus::Ok,
            payload,
        },
        Err(_) => error_response(request_id, host, SessionError::Invalid),
    }
}

fn error_response(request_id: u64, host: &ExecutionHost, error: SessionError) -> ResponsePacket {
    let payload = serde_json::to_vec(&error).unwrap_or_else(|_| b"\"invalid\"".to_vec());
    ResponsePacket {
        protocol_version: PROTOCOL_VERSION,
        request_id,
        host: host.clone(),
        status: PacketStatus::Error,
        payload,
    }
}
