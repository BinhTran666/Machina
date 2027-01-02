//! Narrow host-transport bridge state managed by Tauri.

use machina_ipc_protocol::{
    CatalogQuery, CatalogReply, CommandFrame, EventFrame, ExecutionHost as WireHost,
    HostSessionSnapshot, PROTOCOL_VERSION, ProtocolVersion, RequestId, SessionError, SessionScope,
};
use machina_platform::{
    ExecutionHost as PlatformHost, PacketClient, PacketStatus, ResponsePacket, RpcOperation,
    TransportError,
};
use serde::Serialize;
use std::{
    collections::{HashMap, VecDeque},
    future::Future,
    pin::Pin,
    sync::{Arc, Mutex, RwLock},
};
use tokio::sync::oneshot;

const MAX_PENDING_NEXT: usize = 128;

pub type BridgeFuture<'a, T> = Pin<Box<dyn Future<Output = Result<T, SessionError>> + Send + 'a>>;

pub trait AgentHostBridge: Send + Sync + 'static {
    fn discover(&self, query: CatalogQuery) -> BridgeFuture<'_, CatalogReply>;
    fn submit(&self, frame: CommandFrame) -> BridgeFuture<'_, ()>;
    fn next(
        &self,
        scope: SessionScope,
        after: u32,
        cancel: oneshot::Receiver<()>,
    ) -> BridgeFuture<'_, EventFrame>;
    fn snapshot(&self, scope: SessionScope) -> BridgeFuture<'_, HostSessionSnapshot>;
}

struct DisconnectedBridge;

impl AgentHostBridge for DisconnectedBridge {
    fn discover(&self, _query: CatalogQuery) -> BridgeFuture<'_, CatalogReply> {
        Box::pin(async { Err(SessionError::Unavailable) })
    }

    fn submit(&self, _frame: CommandFrame) -> BridgeFuture<'_, ()> {
        Box::pin(async { Err(SessionError::Unavailable) })
    }

    fn next(
        &self,
        _scope: SessionScope,
        _after: u32,
        _cancel: oneshot::Receiver<()>,
    ) -> BridgeFuture<'_, EventFrame> {
        Box::pin(async { Err(SessionError::Unavailable) })
    }

    fn snapshot(&self, _scope: SessionScope) -> BridgeFuture<'_, HostSessionSnapshot> {
        Box::pin(async { Err(SessionError::Unavailable) })
    }
}

struct PendingNext {
    owner: Arc<()>,
    cancel: oneshot::Sender<()>,
}

struct CancelRegistry {
    completed: VecDeque<machina_domain::session::RequestId>,
    active: HashMap<machina_domain::session::RequestId, PendingNext>,
    early: VecDeque<machina_domain::session::RequestId>,
}

impl CancelRegistry {
    fn new() -> Self {
        Self {
            active: HashMap::new(),
            early: VecDeque::new(),
            completed: VecDeque::new(),
        }
    }
}

/// Shared Tauri state holding the active host bridge and bounded `next` cancellations.
pub struct HostBridgeState {
    bridge: Arc<dyn AgentHostBridge>,
    cancels: Arc<Mutex<CancelRegistry>>,
}

impl HostBridgeState {
    #[must_use]
    pub fn disconnected() -> Self {
        Self::new(Arc::new(DisconnectedBridge))
    }

    #[must_use]
    pub fn new(bridge: Arc<dyn AgentHostBridge>) -> Self {
        Self {
            bridge,
            cancels: Arc::new(Mutex::new(CancelRegistry::new())),
        }
    }

    pub async fn discover(&self, query: CatalogQuery) -> Result<CatalogReply, SessionError> {
        self.bridge.discover(query).await
    }

    pub async fn submit(&self, frame: CommandFrame) -> Result<(), SessionError> {
        self.bridge.submit(frame).await
    }

    pub async fn snapshot(&self, scope: SessionScope) -> Result<HostSessionSnapshot, SessionError> {
        self.bridge.snapshot(scope).await
    }

    pub async fn next(
        &self,
        scope: SessionScope,
        after: u32,
        request_id: RequestId,
    ) -> Result<EventFrame, SessionError> {
        if after == u32::MAX {
            return Err(SessionError::Invalid);
        }
        let key = request_id.0;
        let owner = Arc::new(());
        let (tx, rx) = oneshot::channel();
        {
            let mut guard = self.cancels.lock().map_err(|_| SessionError::Unavailable)?;
            if let Some(pos) = guard.early.iter().position(|entry| entry == &key) {
                guard.early.remove(pos);
                return Err(SessionError::Interrupted);
            }
            if guard.active.contains_key(&key) {
                return Err(SessionError::Conflict);
            }
            if guard.active.len() >= MAX_PENDING_NEXT {
                return Err(SessionError::Timeout);
            }
            guard.active.insert(
                key.clone(),
                PendingNext {
                    owner: Arc::clone(&owner),
                    cancel: tx,
                },
            );
        }
        let _cleanup = CancelCleanupGuard {
            owner,
            cancels: Arc::clone(&self.cancels),
            key,
        };
        self.bridge.next(scope, after, rx).await
    }

    pub fn cancel_next(&self, request_id: &RequestId) -> Result<(), SessionError> {
        let sender = {
            let mut guard = self.cancels.lock().map_err(|_| SessionError::Unavailable)?;
            if let Some(tx) = guard.active.remove(&request_id.0) {
                Some(tx.cancel)
            } else if guard.completed.contains(&request_id.0) {
                None
            } else {
                if !guard.early.iter().any(|entry| entry == &request_id.0) {
                    if guard.early.len() >= MAX_PENDING_NEXT {
                        guard.early.pop_front();
                    }
                    guard.early.push_back(request_id.0.clone());
                }
                None
            }
        };
        if let Some(tx) = sender
            && tx.send(()).is_err()
        {
            // Target waiter already finished.
        }
        Ok(())
    }
}

struct CancelCleanupGuard {
    owner: Arc<()>,
    cancels: Arc<Mutex<CancelRegistry>>,
    key: machina_domain::session::RequestId,
}

impl Drop for CancelCleanupGuard {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.cancels.lock() {
            // A cancelled wait can finish after a replacement registered the same key.
            if guard
                .active
                .get(&self.key)
                .is_some_and(|pending| Arc::ptr_eq(&pending.owner, &self.owner))
            {
                guard.active.remove(&self.key);
                // A late cancel should not be mistaken for an early cancellation.
                if guard.completed.len() >= MAX_PENDING_NEXT {
                    guard.completed.pop_front();
                }
                guard.completed.push_back(self.key.clone());
            }
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct NextRequestBody {
    scope: SessionScope,
    after: u32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SnapshotRequestBody {
    protocol_version: ProtocolVersion,
    scope: SessionScope,
}

/// Concrete bridge routing strictly by exact execution host with zero cross-host fallback.
pub struct RemoteHostBridge {
    clients: RwLock<HashMap<PlatformHost, Arc<PacketClient>>>,
    max_frame_bytes: usize,
}

impl RemoteHostBridge {
    #[must_use]
    pub fn new(max_frame_bytes: usize) -> Self {
        Self {
            clients: RwLock::new(HashMap::new()),
            max_frame_bytes,
        }
    }

    pub fn register(&self, host: PlatformHost, client: Arc<PacketClient>) {
        if let Ok(mut guard) = self.clients.write() {
            guard.insert(host, client);
        }
    }

    pub fn remove(&self, host: &PlatformHost) {
        if let Ok(mut guard) = self.clients.write() {
            guard.remove(host);
        }
    }

    fn client_for(
        &self,
        wire: &WireHost,
    ) -> Result<(PlatformHost, Arc<PacketClient>), SessionError> {
        let host = to_platform_host(wire);
        let client = self
            .clients
            .read()
            .map_err(|_| SessionError::Unavailable)?
            .get(&host)
            .cloned()
            .filter(|conn| !conn.is_closed())
            .ok_or(SessionError::Unavailable)?;
        Ok((host, client))
    }
}

impl AgentHostBridge for RemoteHostBridge {
    fn discover(&self, query: CatalogQuery) -> BridgeFuture<'_, CatalogReply> {
        Box::pin(async move {
            let (host, client) = self.client_for(&query.host)?;
            let payload = serde_json::to_vec(&query).map_err(|_| SessionError::Invalid)?;
            if payload.len() > self.max_frame_bytes {
                return Err(SessionError::Invalid);
            }
            let resp = client
                .request(RpcOperation::Discover, payload)
                .await
                .map_err(map_transport_error)?;
            let reply: CatalogReply = decode_response(resp, &host)?;
            if reply.query != query {
                return Err(SessionError::Stale);
            }
            Ok(reply)
        })
    }

    fn submit(&self, frame: CommandFrame) -> BridgeFuture<'_, ()> {
        Box::pin(async move {
            let (host, client) = self.client_for(&frame.scope.host)?;
            let payload = serde_json::to_vec(&frame).map_err(|_| SessionError::Invalid)?;
            if payload.len() > self.max_frame_bytes {
                return Err(SessionError::Invalid);
            }
            let resp = client
                .request(RpcOperation::Submit, payload)
                .await
                .map_err(map_transport_error)?;
            decode_response::<()>(resp, &host)
        })
    }

    fn next(
        &self,
        scope: SessionScope,
        after: u32,
        cancel: oneshot::Receiver<()>,
    ) -> BridgeFuture<'_, EventFrame> {
        Box::pin(async move {
            let (host, client) = self.client_for(&scope.host)?;
            let payload = serde_json::to_vec(&NextRequestBody {
                scope: scope.clone(),
                after,
            })
            .map_err(|_| SessionError::Invalid)?;
            if payload.len() > self.max_frame_bytes {
                return Err(SessionError::Invalid);
            }
            let resp = client
                .request_cancellable(RpcOperation::Next, payload, cancel)
                .await
                .map_err(map_transport_error)?;
            let frame: EventFrame = decode_response(resp, &host)?;
            if !frame.is_next(&scope, after) {
                return Err(SessionError::Stale);
            }
            Ok(frame)
        })
    }

    fn snapshot(&self, scope: SessionScope) -> BridgeFuture<'_, HostSessionSnapshot> {
        Box::pin(async move {
            let (host, client) = self.client_for(&scope.host)?;
            let payload = serde_json::to_vec(&SnapshotRequestBody {
                protocol_version: ProtocolVersion,
                scope: scope.clone(),
            })
            .map_err(|_| SessionError::Invalid)?;
            if payload.len() > self.max_frame_bytes {
                return Err(SessionError::Invalid);
            }
            let resp = client
                .request(RpcOperation::Snapshot, payload)
                .await
                .map_err(map_transport_error)?;
            let snapshot: HostSessionSnapshot = decode_response(resp, &host)?;
            if snapshot.scope != scope {
                return Err(SessionError::Stale);
            }
            Ok(snapshot)
        })
    }
}

fn to_platform_host(wire: &WireHost) -> PlatformHost {
    match wire {
        WireHost::Windows {} => PlatformHost::Windows,
        WireHost::MacOS {} => PlatformHost::MacOS,
        WireHost::Linux {} => PlatformHost::Linux,
        WireHost::Wsl { distro } => PlatformHost::Wsl(distro.0.clone()),
    }
}

pub(crate) fn map_transport_error(err: TransportError) -> SessionError {
    match err {
        TransportError::InvalidFrame | TransportError::FrameTooLarge => SessionError::Invalid,
        TransportError::IncompatibleProtocol => SessionError::Unsupported,
        TransportError::HostMismatch => SessionError::Stale,
        TransportError::AuthenticationFailed | TransportError::Unauthorized => {
            SessionError::AuthenticationRequired
        }
        TransportError::Disconnected | TransportError::Io | TransportError::TransientIo => {
            SessionError::Unavailable
        }
        TransportError::InterruptedInFlight | TransportError::Cancelled => {
            SessionError::Interrupted
        }
        TransportError::Timeout => SessionError::Timeout,
    }
}

fn decode_response<T: serde::de::DeserializeOwned>(
    response: ResponsePacket,
    expected_host: &PlatformHost,
) -> Result<T, SessionError> {
    if response.protocol_version != PROTOCOL_VERSION {
        return Err(SessionError::Unsupported);
    }
    if response.host != *expected_host {
        return Err(SessionError::Stale);
    }
    match response.status {
        PacketStatus::Ok => {
            serde_json::from_slice(&response.payload).map_err(|_| SessionError::Invalid)
        }
        PacketStatus::Error => {
            let err: SessionError =
                serde_json::from_slice(&response.payload).map_err(|_| SessionError::Invalid)?;
            Err(err)
        }
    }
}
