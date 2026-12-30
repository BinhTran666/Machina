//! Bounded multiplexed RPC packet client over an authenticated bidirectional stream.

use crate::{
    error::TransportError,
    frame::write_frame,
    handshake::{ExecutionHost, HandshakeReceipt},
    packet::{
        CancelNextPayload, RequestPacket, ResponsePacket, RpcOperation, encode_request_packet,
        read_response_packet,
    },
};
use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncWrite},
    sync::{mpsc, oneshot, watch},
    task::JoinHandle,
};

type PendingMap = HashMap<u64, oneshot::Sender<Result<ResponsePacket, TransportError>>>;

#[derive(Debug, Clone, Copy)]
pub struct MuxConfig {
    pub max_frame_bytes: usize,
    pub write_timeout: Duration,
    pub max_in_flight: usize,
}

/// Multiplexes request/response packets over one authenticated stream.
/// Never automatically replays a request after disconnect.
pub struct PacketClient {
    protocol_version: u16,
    bound_host: ExecutionHost,
    server_id: String,
    max_frame_bytes: usize,
    write_timeout: Duration,
    max_in_flight: usize,
    next_id: AtomicU64,
    closed: Arc<AtomicBool>,
    stop_tx: watch::Sender<bool>,
    pending: Arc<Mutex<PendingMap>>,
    writer_tx: Mutex<Option<mpsc::Sender<Vec<u8>>>>,
    tasks: Mutex<Vec<JoinHandle<()>>>,
}

struct PendingGuard<'a> {
    client: &'a PacketClient,
    request_id: u64,
    cancel_slot: Option<mpsc::OwnedPermit<Vec<u8>>>,
    completed: bool,
}

impl Drop for PendingGuard<'_> {
    fn drop(&mut self) {
        if self.completed {
            return;
        }
        let removed = remove_pending(&self.client.pending, self.request_id).is_some();
        if removed && let Some(slot) = self.cancel_slot.take() {
            self.client.send_cancel(self.request_id, slot);
        }
    }
}

#[derive(Clone)]
struct WorkerShared {
    closed: Arc<AtomicBool>,
    stop_tx: watch::Sender<bool>,
    pending: Arc<Mutex<PendingMap>>,
}

impl PacketClient {
    pub fn new<S>(stream: S, receipt: HandshakeReceipt, config: MuxConfig) -> Self
    where
        S: AsyncRead + AsyncWrite + Send + 'static,
    {
        let (reader, writer) = tokio::io::split(stream);
        let max_in_flight = config.max_in_flight.max(1);
        // Each Next reserves a second slot so dropping its future can enqueue
        // CancelNext synchronously behind it, even before the writer runs.
        let (tx, rx) = mpsc::channel::<Vec<u8>>(
            max_in_flight
                .saturating_mul(2)
                .min(tokio::sync::Semaphore::MAX_PERMITS),
        );
        let closed = Arc::new(AtomicBool::new(false));
        let (stop_tx, writer_stop_rx) = watch::channel(false);
        let reader_stop_rx = stop_tx.subscribe();
        let pending: Arc<Mutex<PendingMap>> = Arc::new(Mutex::new(HashMap::new()));
        let shared = WorkerShared {
            closed: Arc::clone(&closed),
            stop_tx: stop_tx.clone(),
            pending: Arc::clone(&pending),
        };

        let writer_task = spawn_writer_task(
            writer,
            rx,
            writer_stop_rx,
            shared.clone(),
            config.max_frame_bytes,
            config.write_timeout,
        );
        let reader_task = spawn_reader_task(
            reader,
            reader_stop_rx,
            shared,
            receipt.protocol_version,
            receipt.host.clone(),
            config.max_frame_bytes,
        );

        Self {
            protocol_version: receipt.protocol_version,
            bound_host: receipt.host,
            server_id: receipt.server_id,
            max_frame_bytes: config.max_frame_bytes,
            write_timeout: config.write_timeout,
            max_in_flight,
            next_id: AtomicU64::new(1),
            closed,
            stop_tx,
            pending,
            writer_tx: Mutex::new(Some(tx)),
            tasks: Mutex::new(vec![writer_task, reader_task]),
        }
    }

    #[must_use]
    pub fn server_id(&self) -> &str {
        &self.server_id
    }

    #[must_use]
    pub fn bound_host(&self) -> &ExecutionHost {
        &self.bound_host
    }

    #[must_use]
    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::Acquire)
    }

    pub async fn request(
        &self,
        operation: RpcOperation,
        payload: Vec<u8>,
    ) -> Result<ResponsePacket, TransportError> {
        let (mut guard, rx) = self.enqueue(operation, payload).await?;
        match rx.await {
            Ok(res) => {
                guard.completed = true;
                res
            }
            Err(_) => Err(TransportError::InterruptedInFlight),
        }
    }

    pub async fn request_cancellable(
        &self,
        operation: RpcOperation,
        payload: Vec<u8>,
        mut cancel: oneshot::Receiver<()>,
    ) -> Result<ResponsePacket, TransportError> {
        if cancel.try_recv().is_ok() {
            return Err(TransportError::Cancelled);
        }
        let (mut guard, rx) = self.enqueue(operation, payload).await?;
        tokio::select! {
            result = rx => match result {
                Ok(res) => {
                    guard.completed = true;
                    res
                }
                Err(_) => Err(TransportError::InterruptedInFlight),
            },
            _ = &mut cancel => {
                drop(guard);
                Err(TransportError::Cancelled)
            }
        }
    }

    pub fn shutdown(&self) {
        fail_all(
            &self.closed,
            &self.stop_tx,
            &self.pending,
            TransportError::InterruptedInFlight,
        );
        if let Ok(mut guard) = self.writer_tx.lock() {
            guard.take();
        }
        if let Ok(mut tasks) = self.tasks.lock() {
            for handle in tasks.drain(..) {
                handle.abort();
            }
        }
    }

    async fn enqueue(
        &self,
        operation: RpcOperation,
        payload: Vec<u8>,
    ) -> Result<
        (
            PendingGuard<'_>,
            oneshot::Receiver<Result<ResponsePacket, TransportError>>,
        ),
        TransportError,
    > {
        if self.is_closed() {
            return Err(TransportError::Disconnected);
        }
        let request_id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let packet = RequestPacket {
            protocol_version: self.protocol_version,
            request_id,
            host: self.bound_host.clone(),
            operation,
            payload,
        };
        let encoded = encode_request_packet(&packet, self.max_frame_bytes)?;
        let tx = {
            let guard = self
                .writer_tx
                .lock()
                .map_err(|_| TransportError::Disconnected)?;
            guard.clone().ok_or(TransportError::Disconnected)?
        };
        let (resp_tx, resp_rx) = oneshot::channel();
        {
            let mut guard = self
                .pending
                .lock()
                .map_err(|_| TransportError::Disconnected)?;
            if self.is_closed() {
                return Err(TransportError::Disconnected);
            }
            if guard.len() >= self.max_in_flight {
                return Err(TransportError::Timeout);
            }
            guard.insert(request_id, resp_tx);
        }
        let mut pending_guard = PendingGuard {
            client: self,
            request_id,
            cancel_slot: None,
            completed: false,
        };
        let enqueue = async {
            let slot = if operation == RpcOperation::Next {
                Some(
                    tx.clone()
                        .reserve_owned()
                        .await
                        .map_err(|_| TransportError::Disconnected)?,
                )
            } else {
                None
            };
            tx.send(encoded)
                .await
                .map_err(|_| TransportError::Disconnected)?;
            Ok::<_, TransportError>(slot)
        };
        pending_guard.cancel_slot = tokio::time::timeout(self.write_timeout, enqueue)
            .await
            .map_err(|_| TransportError::Timeout)??;
        Ok((pending_guard, resp_rx))
    }

    fn send_cancel(&self, target_request_id: u64, slot: mpsc::OwnedPermit<Vec<u8>>) {
        if self.is_closed() {
            return;
        }
        let Ok(payload) = serde_json::to_vec(&CancelNextPayload { target_request_id }) else {
            return;
        };
        let cancel_id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let packet = RequestPacket {
            protocol_version: self.protocol_version,
            request_id: cancel_id,
            host: self.bound_host.clone(),
            operation: RpcOperation::CancelNext,
            payload,
        };
        let Ok(encoded) = encode_request_packet(&packet, self.max_frame_bytes) else {
            return;
        };
        drop(slot.send(encoded));
    }
}

impl Drop for PacketClient {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn spawn_writer_task<W>(
    mut writer: W,
    mut rx: mpsc::Receiver<Vec<u8>>,
    mut stop_rx: watch::Receiver<bool>,
    shared: WorkerShared,
    max_frame_bytes: usize,
    write_timeout: Duration,
) -> JoinHandle<()>
where
    W: AsyncWrite + Unpin + Send + 'static,
{
    tokio::spawn(async move {
        loop {
            if *stop_rx.borrow() {
                break;
            }
            let frame = tokio::select! {
                () = wait_for_stop(&mut stop_rx) => break,
                maybe_frame = rx.recv() => {
                    let Some(frame) = maybe_frame else { break };
                    frame
                }
            };
            let res = tokio::select! {
                () = wait_for_stop(&mut stop_rx) => break,
                res = tokio::time::timeout(
                    write_timeout,
                    write_frame(&mut writer, &frame, max_frame_bytes),
                ) => res,
            };
            if !matches!(res, Ok(Ok(()))) {
                break;
            }
        }
        fail_all(
            &shared.closed,
            &shared.stop_tx,
            &shared.pending,
            TransportError::InterruptedInFlight,
        );
    })
}

fn spawn_reader_task<R>(
    mut reader: R,
    mut stop_rx: watch::Receiver<bool>,
    shared: WorkerShared,
    expected_version: u16,
    expected_host: ExecutionHost,
    max_frame_bytes: usize,
) -> JoinHandle<()>
where
    R: AsyncRead + Unpin + Send + 'static,
{
    tokio::spawn(async move {
        loop {
            if *stop_rx.borrow() {
                break;
            }
            let read_res = tokio::select! {
                () = wait_for_stop(&mut stop_rx) => break,
                res = read_response_packet(&mut reader, max_frame_bytes) => res,
            };
            match read_res {
                Ok(packet) => {
                    if packet.protocol_version != expected_version {
                        fail_all(
                            &shared.closed,
                            &shared.stop_tx,
                            &shared.pending,
                            TransportError::IncompatibleProtocol,
                        );
                        break;
                    }
                    if packet.host != expected_host {
                        fail_all(
                            &shared.closed,
                            &shared.stop_tx,
                            &shared.pending,
                            TransportError::HostMismatch,
                        );
                        break;
                    }
                    if let Some(waiter) = remove_pending(&shared.pending, packet.request_id)
                        && waiter.send(Ok(packet)).is_err()
                    {
                        // Caller cancelled or dropped its receiver before the response arrived.
                    }
                }
                Err(err) => {
                    let mapped = match err {
                        TransportError::Disconnected
                        | TransportError::Io
                        | TransportError::TransientIo => TransportError::InterruptedInFlight,
                        TransportError::InvalidFrame => TransportError::InvalidFrame,
                        TransportError::FrameTooLarge => TransportError::FrameTooLarge,
                        TransportError::IncompatibleProtocol => {
                            TransportError::IncompatibleProtocol
                        }
                        TransportError::HostMismatch => TransportError::HostMismatch,
                        TransportError::AuthenticationFailed => {
                            TransportError::AuthenticationFailed
                        }
                        TransportError::Unauthorized => TransportError::Unauthorized,
                        TransportError::InterruptedInFlight => TransportError::InterruptedInFlight,
                        TransportError::Timeout => TransportError::Timeout,
                        TransportError::Cancelled => TransportError::Cancelled,
                    };
                    fail_all(&shared.closed, &shared.stop_tx, &shared.pending, mapped);
                    break;
                }
            }
        }
    })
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

fn remove_pending(
    pending: &Arc<Mutex<PendingMap>>,
    request_id: u64,
) -> Option<oneshot::Sender<Result<ResponsePacket, TransportError>>> {
    pending
        .lock()
        .ok()
        .and_then(|mut guard| guard.remove(&request_id))
}

fn fail_all(
    closed: &Arc<AtomicBool>,
    stop_tx: &watch::Sender<bool>,
    pending: &Arc<Mutex<PendingMap>>,
    error: TransportError,
) {
    if closed.swap(true, Ordering::AcqRel) {
        return;
    }
    if let Ok(mut guard) = pending.lock() {
        for (_, waiter) in guard.drain() {
            if waiter.send(Err(error)).is_err() {
                // Caller cancelled or dropped its receiver during teardown.
            }
        }
    }
    stop_tx.send_replace(true);
}
