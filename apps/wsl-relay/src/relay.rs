//! Authenticated bidirectional relay and stdio-to-local bridge.

use crate::{
    config::RelayConfig,
    inspect::{verify_request_packet, verify_response_packet},
};
use machina_ipc_protocol::{PROTOCOL_VERSION, SessionError};
use machina_platform::{
    AuthSecret, ClientRole, DistroId, ExecutionHost, HandshakeConfig, IoPair, LocalEndpoint,
    LocalListener, LocalStream, PacketStatus, ResponsePacket, ServerHandshakeConfig,
    TransportError, client_handshake, random_id_hex, read_request_packet, read_response_packet,
    server_handshake, write_request_packet, write_response_packet,
};
use std::{future::Future, pin::Pin, process::Stdio, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncRead, AsyncWrite},
    process::{Child, Command},
    sync::{Semaphore, watch},
    task::JoinHandle,
};

const ACCEPT_RETRY_DELAY: Duration = Duration::from_millis(25);

pub trait RelayStream: AsyncRead + AsyncWrite + Unpin + Send + 'static {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send + 'static> RelayStream for T {}

pub type BoxedRelayStream = Box<dyn RelayStream>;

pub trait UpstreamConnector: Send + Sync + 'static {
    fn connect(
        &self,
    ) -> Pin<Box<dyn Future<Output = Result<BoxedRelayStream, TransportError>> + Send + '_>>;
}

pub struct LocalEndpointUpstream {
    endpoint: LocalEndpoint,
}

impl LocalEndpointUpstream {
    #[must_use]
    pub fn new(endpoint: LocalEndpoint) -> Self {
        Self { endpoint }
    }
}

impl UpstreamConnector for LocalEndpointUpstream {
    fn connect(
        &self,
    ) -> Pin<Box<dyn Future<Output = Result<BoxedRelayStream, TransportError>> + Send + '_>> {
        let ep = self.endpoint.clone();
        Box::pin(async move {
            let stream = LocalStream::connect(&ep).await?;
            Ok(Box::new(stream) as BoxedRelayStream)
        })
    }
}

/// Spawns a direct executable (never a shell) communicating over piped stdio.
pub struct SubprocessBridgeUpstream {
    program: String,
    args: Vec<String>,
    init_stdin: Option<Vec<u8>>,
}

impl SubprocessBridgeUpstream {
    #[must_use]
    pub fn new(program: String, args: Vec<String>) -> Self {
        Self {
            program,
            args,
            init_stdin: None,
        }
    }

    #[must_use]
    pub fn with_init_stdin(mut self, bytes: Vec<u8>) -> Self {
        self.init_stdin = Some(bytes);
        self
    }
}

struct ChildIoStream {
    _child: Child,
    io: IoPair<tokio::process::ChildStdout, tokio::process::ChildStdin>,
}

impl AsyncRead for ChildIoStream {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &mut tokio::io::ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        Pin::new(&mut self.io).poll_read(cx, buf)
    }
}

impl AsyncWrite for ChildIoStream {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &[u8],
    ) -> std::task::Poll<std::io::Result<usize>> {
        Pin::new(&mut self.io).poll_write(cx, buf)
    }

    fn poll_flush(
        mut self: Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        Pin::new(&mut self.io).poll_flush(cx)
    }

    fn poll_shutdown(
        mut self: Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        Pin::new(&mut self.io).poll_shutdown(cx)
    }
}

impl UpstreamConnector for SubprocessBridgeUpstream {
    fn connect(
        &self,
    ) -> Pin<Box<dyn Future<Output = Result<BoxedRelayStream, TransportError>> + Send + '_>> {
        let program = self.program.clone();
        let args = self.args.clone();
        let init_stdin = self.init_stdin.clone();
        Box::pin(async move {
            let mut cmd = Command::new(&program);
            cmd.args(&args)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .kill_on_drop(true);
            let mut child = cmd.spawn().map_err(|_| TransportError::Io)?;
            let mut stdin = child.stdin.take().ok_or(TransportError::Io)?;
            let stdout = child.stdout.take().ok_or(TransportError::Io)?;
            if let Some(prefix) = init_stdin {
                tokio::io::AsyncWriteExt::write_all(&mut stdin, &prefix)
                    .await
                    .map_err(|_| TransportError::Io)?;
                tokio::io::AsyncWriteExt::flush(&mut stdin)
                    .await
                    .map_err(|_| TransportError::Io)?;
            }
            Ok(Box::new(ChildIoStream {
                _child: child,
                io: IoPair::new(stdout, stdin),
            }) as BoxedRelayStream)
        })
    }
}

pub struct RelayHandle {
    shutdown_tx: Option<watch::Sender<bool>>,
    accept_task: Option<JoinHandle<()>>,
}

impl RelayHandle {
    pub async fn shutdown(mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            tx.send_replace(true);
        }
        if let Some(task) = self.accept_task.take()
            && task.await.is_err()
        {
            // Accept loop already stopped.
        }
    }
}

impl Drop for RelayHandle {
    fn drop(&mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            tx.send_replace(true);
        }
        if let Some(task) = self.accept_task.take() {
            task.abort();
        }
    }
}

pub struct WslRelay;

impl WslRelay {
    pub fn bind_local(
        listen_endpoint: LocalEndpoint,
        config: RelayConfig,
        upstream: Arc<dyn UpstreamConnector>,
    ) -> Result<RelayHandle, TransportError> {
        let mut listener = LocalListener::bind(&listen_endpoint)?;
        let relay_id = random_id_hex()?;
        let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
        let conn_stop_tx = shutdown_tx.clone();
        let conn_limit = Arc::new(Semaphore::new(config.max_connections.max(1)));
        let cfg = Arc::new(config);

        let accept_task = tokio::spawn(async move {
            let mut connections = tokio::task::JoinSet::new();
            loop {
                tokio::select! {
                    () = wait_for_stop(&mut shutdown_rx) => break,
                    Some(_) = connections.join_next(), if !connections.is_empty() => {}
                    accepted = listener.accept() => {
                        match accepted {
                            Ok(client_stream) => {
                                let Ok(permit) = Arc::clone(&conn_limit).try_acquire_owned() else {
                                    drop(client_stream);
                                    continue;
                                };
                                let cfg = Arc::clone(&cfg);
                                let up = Arc::clone(&upstream);
                                let id = relay_id.clone();
                                let mut stop_rx = conn_stop_tx.subscribe();
                                connections.spawn(async move {
                                    let _permit = permit;
                                    handle_client(client_stream, cfg, id, up, &mut stop_rx).await;
                                });
                            }
                            Err(
                                TransportError::Unauthorized
                                | TransportError::AuthenticationFailed
                                | TransportError::Disconnected,
                            ) => continue,
                            Err(TransportError::TransientIo) => {
                                tokio::select! {
                                    () = wait_for_stop(&mut shutdown_rx) => break,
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
            drop(listener);
            while connections.join_next().await.is_some() {}
        });

        Ok(RelayHandle {
            shutdown_tx: Some(shutdown_tx),
            accept_task: Some(accept_task),
        })
    }
}

/// Bridges stdin/stdout inside a WSL distro to a local authenticated daemon endpoint.
pub async fn serve_stdio_bridge(
    distro: DistroId,
    upstream_endpoint: LocalEndpoint,
    secret: AuthSecret,
    max_frame_bytes: usize,
    handshake_timeout: Duration,
    write_timeout: Duration,
) -> Result<(), TransportError> {
    let mut stdio = IoPair::new(tokio::io::stdin(), tokio::io::stdout());
    let bound_host = ExecutionHost::Wsl(distro.clone());
    let server_id = random_id_hex()?;
    server_handshake(
        &mut stdio,
        &ServerHandshakeConfig {
            protocol_version: PROTOCOL_VERSION,
            bound_host: bound_host.clone(),
            server_id,
            secret: secret.clone(),
            allowed_roles: vec![ClientRole::Relay],
            timeout: handshake_timeout,
        },
    )
    .await?;

    let mut upstream = LocalStream::connect(&upstream_endpoint).await?;
    client_handshake(
        &mut upstream,
        &HandshakeConfig {
            protocol_version: PROTOCOL_VERSION,
            expected_host: bound_host,
            secret,
            role: ClientRole::Relay,
            timeout: handshake_timeout,
        },
    )
    .await?;

    let (_tx, mut stop_rx) = watch::channel(false);
    forward_bidirectional(
        stdio,
        upstream,
        distro,
        max_frame_bytes,
        write_timeout,
        &mut stop_rx,
    )
    .await;
    Ok(())
}

async fn wait_for_stop(stop_rx: &mut watch::Receiver<bool>) {
    if *stop_rx.borrow() {
        return;
    }
    while stop_rx.changed().await.is_ok() {
        if *stop_rx.borrow() {
            return;
        }
    }
}

async fn handle_client<C>(
    mut client: C,
    config: Arc<RelayConfig>,
    relay_id: String,
    upstream_connector: Arc<dyn UpstreamConnector>,
    stop_rx: &mut watch::Receiver<bool>,
) where
    C: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    if *stop_rx.borrow() {
        return;
    }
    let bound_host = config.bound_host();
    let server_hs_cfg = ServerHandshakeConfig {
        protocol_version: PROTOCOL_VERSION,
        bound_host: bound_host.clone(),
        server_id: relay_id,
        secret: config.client_secret.clone(),
        allowed_roles: vec![ClientRole::Shell],
        timeout: config.handshake_timeout,
    };
    let hs_res = tokio::select! {
        biased;
        () = wait_for_stop(stop_rx) => return,
        res = server_handshake(&mut client, &server_hs_cfg) => res,
    };
    if hs_res.is_err() {
        return;
    }

    let connect_res = tokio::select! {
        biased;
        () = wait_for_stop(stop_rx) => return,
        res = tokio::time::timeout(config.handshake_timeout, upstream_connector.connect()) => res,
    };
    let Ok(Ok(mut upstream)) = connect_res else {
        return;
    };
    let client_hs_cfg = HandshakeConfig {
        protocol_version: PROTOCOL_VERSION,
        expected_host: bound_host,
        secret: config.upstream_secret.clone(),
        role: ClientRole::Relay,
        timeout: config.handshake_timeout,
    };
    let up_hs_res = tokio::select! {
        biased;
        () = wait_for_stop(stop_rx) => return,
        res = client_handshake(&mut upstream, &client_hs_cfg) => res,
    };
    if up_hs_res.is_err() {
        return;
    }

    forward_bidirectional(
        client,
        upstream,
        config.distro.clone(),
        config.max_frame_bytes,
        config.write_timeout,
        stop_rx,
    )
    .await;
}

async fn forward_bidirectional<C, U>(
    client: C,
    upstream: U,
    distro: DistroId,
    max_frame_bytes: usize,
    write_timeout: Duration,
    stop_rx: &mut watch::Receiver<bool>,
) where
    C: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    U: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    if *stop_rx.borrow() {
        return;
    }
    let (mut cl_r, cl_w) = tokio::io::split(client);
    let (mut up_r, mut up_w) = tokio::io::split(upstream);
    let cl_w = Arc::new(tokio::sync::Mutex::new(cl_w));
    let (done_tx, mut done_rx) = watch::channel(false);

    let c2u_done = done_tx.clone();
    let c2u_cl_w = Arc::clone(&cl_w);
    let c2u_distro = distro.clone();
    let mut c2u_stop = stop_rx.clone();
    let c2u = tokio::spawn(async move {
        let host = ExecutionHost::Wsl(c2u_distro.clone());
        loop {
            let pkt = tokio::select! {
                biased;
                () = wait_for_stop(&mut c2u_stop) => break,
                res = read_request_packet(&mut cl_r, max_frame_bytes) => {
                    let Ok(pkt) = res else { break };
                    pkt
                }
            };
            if let Err(err) = verify_request_packet(&pkt, &c2u_distro) {
                let err_resp = error_response(pkt.request_id, &host, err);
                let mut writer = c2u_cl_w.lock().await;
                let res = tokio::time::timeout(
                    write_timeout,
                    write_response_packet(&mut *writer, &err_resp, max_frame_bytes),
                )
                .await;
                if !matches!(res, Ok(Ok(()))) {
                    break;
                }
                continue;
            }
            let res = tokio::time::timeout(
                write_timeout,
                write_request_packet(&mut up_w, &pkt, max_frame_bytes),
            )
            .await;
            if !matches!(res, Ok(Ok(()))) {
                break;
            }
        }
        c2u_done.send_replace(true);
    });

    let u2c_done = done_tx;
    let mut u2c_stop = stop_rx.clone();
    let u2c = tokio::spawn(async move {
        loop {
            let pkt = tokio::select! {
                biased;
                () = wait_for_stop(&mut u2c_stop) => break,
                res = read_response_packet(&mut up_r, max_frame_bytes) => {
                    let Ok(pkt) = res else { break };
                    pkt
                }
            };
            if verify_response_packet(&pkt, &distro).is_err() {
                break;
            }
            let mut writer = cl_w.lock().await;
            let res = tokio::time::timeout(
                write_timeout,
                write_response_packet(&mut *writer, &pkt, max_frame_bytes),
            )
            .await;
            if !matches!(res, Ok(Ok(()))) {
                break;
            }
        }
        u2c_done.send_replace(true);
    });

    tokio::select! {
        () = wait_for_stop(stop_rx) => {}
        () = wait_for_stop(&mut done_rx) => {}
    }
    c2u.abort();
    u2c.abort();
    if c2u.await.is_err() {
        // Forwarding task aborted during shutdown.
    }
    if u2c.await.is_err() {
        // Forwarding task aborted during shutdown.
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
