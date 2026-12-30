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
    sync::{mpsc, oneshot},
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
    pending: Arc<Mutex<PendingMap>>,
    writer_tx: Mutex<Option<mpsc::Sender<Vec<u8>>>>,
    tasks: Mutex<Vec<JoinHandle<()>>>,
}

impl PacketClient {
    pub fn new<S>(stream: S, receipt: HandshakeReceipt, config: MuxConfig) -> Self
    where
        S: AsyncRead + AsyncWrite + Send + 'static,
    {
        let (mut reader, mut writer) = tokio::io::split(stream);
        let max_in_flight = config.max_in_flight.max(1);
        let (tx, mut rx) = mpsc::channel::<Vec<u8>>(max_in_flight);
        let closed = Arc::new(AtomicBool::new(false));
        let pending: Arc<Mutex<PendingMap>> = Arc::new(Mutex::new(HashMap::new()));

        let write_closed = Arc::clone(&closed);
        let write_pending = Arc::clone(&pending);
        let max_frame_bytes = config.max_frame_bytes;
        let write_timeout = config.write_timeout;
        let writer_task = tokio::spawn(async move {
            while let Some(frame) = rx.recv().await {
                let res = tokio::time::timeout(
                    write_timeout,
                    write_frame(&mut writer, &frame, max_frame_bytes),
                )
                .await;
                if !matches!(res, Ok(Ok(()))) {
                    fail_all(
                        &write_closed,
                        &write_pending,
                        TransportError::InterruptedInFlight,
                    );
                    break;
                }
            }
            fail_all(
                &write_closed,
                &write_pending,
                TransportError::InterruptedInFlight,
            );
        });

        let read_closed = Arc::clone(&closed);
        let read_pending = Arc::clone(&pending);
        let expected_version = receipt.protocol_version;
        let expected_host = receipt.host.clone();
        let reader_task = tokio::spawn(async move {
            loop {
                match read_response_packet(&mut reader, max_frame_bytes).await {
                    Ok(packet) => {
                        if packet.protocol_version != expected_version {
                            fail_all(
                                &read_closed,
                                &read_pending,
                                TransportError::IncompatibleProtocol,
                            );
                            break;
                        }
                        if packet.host != expected_host {
                            fail_all(&read_closed, &read_pending, TransportError::HostMismatch);
                            break;
                        }
                        if let Some(waiter) = remove_pending(&read_pending, packet.request_id)
                            && waiter.send(Ok(packet)).is_err()
                        {
                            // Caller cancelled or dropped its receiver before the response arrived.
                        }
                    }
                    Err(err) => {
                        let mapped = match err {
                            TransportError::Disconnected | TransportError::Io => {
                                TransportError::InterruptedInFlight
                            }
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
                            TransportError::InterruptedInFlight => {
                                TransportError::InterruptedInFlight
                            }
                            TransportError::Timeout => TransportError::Timeout,
                            TransportError::Cancelled => TransportError::Cancelled,
                        };
                        fail_all(&read_closed, &read_pending, mapped);
                        break;
                    }
                }
            }
        });

        Self {
            protocol_version: receipt.protocol_version,
            bound_host: receipt.host,
            server_id: receipt.server_id,
            max_frame_bytes,
            write_timeout,
            max_in_flight,
            next_id: AtomicU64::new(1),
            closed,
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
        let (request_id, rx) = self.enqueue(operation, payload).await?;
        rx.await.unwrap_or_else(|_| {
            remove_pending(&self.pending, request_id);
            Err(TransportError::InterruptedInFlight)
        })
    }

    pub async fn request_cancellable(
        &self,
        operation: RpcOperation,
        payload: Vec<u8>,
        cancel: oneshot::Receiver<()>,
    ) -> Result<ResponsePacket, TransportError> {
        let (request_id, rx) = self.enqueue(operation, payload).await?;
        tokio::select! {
            result = rx => result.unwrap_or(Err(TransportError::InterruptedInFlight)),
            _ = cancel => {
                remove_pending(&self.pending, request_id);
                self.send_cancel_best_effort(request_id);
                Err(TransportError::Cancelled)
            }
        }
    }

    pub fn shutdown(&self) {
        self.closed.store(true, Ordering::Release);
        if let Ok(mut guard) = self.writer_tx.lock() {
            guard.take();
        }
        if let Ok(mut tasks) = self.tasks.lock() {
            for handle in tasks.drain(..) {
                handle.abort();
            }
        }
        fail_all(
            &self.closed,
            &self.pending,
            TransportError::InterruptedInFlight,
        );
    }

    async fn enqueue(
        &self,
        operation: RpcOperation,
        payload: Vec<u8>,
    ) -> Result<
        (
            u64,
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
        match tokio::time::timeout(self.write_timeout, tx.send(encoded)).await {
            Ok(Ok(())) => Ok((request_id, resp_rx)),
            Ok(Err(_)) => {
                remove_pending(&self.pending, request_id);
                Err(TransportError::Disconnected)
            }
            Err(_) => {
                remove_pending(&self.pending, request_id);
                Err(TransportError::Timeout)
            }
        }
    }

    fn send_cancel_best_effort(&self, target_request_id: u64) {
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
        let tx = match self.writer_tx.lock() {
            Ok(guard) => guard.clone(),
            Err(_) => return,
        };
        if let Some(sender) = tx
            && sender.try_send(encoded).is_err()
        {
            // Backpressure or closed channel: caller already observed Cancelled.
        }
    }
}

impl Drop for PacketClient {
    fn drop(&mut self) {
        self.shutdown();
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

fn fail_all(closed: &Arc<AtomicBool>, pending: &Arc<Mutex<PendingMap>>, error: TransportError) {
    closed.store(true, Ordering::Release);
    if let Ok(mut guard) = pending.lock() {
        for (_, waiter) in guard.drain() {
            if waiter.send(Err(error)).is_err() {
                // Caller cancelled or dropped its receiver during teardown.
            }
        }
    }
}
