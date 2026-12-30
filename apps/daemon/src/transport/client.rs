//! Authenticated client implementing `AgentCatalog` and `HostChannel`.

use crate::{
    agent_catalog::AgentCatalog,
    transport::{
        HostChannel,
        wire::{NextRequestPayload, execution_host_matches, map_transport_error},
    },
};
use machina_ipc_protocol::{
    CatalogQuery, CatalogReply, CommandFrame, EventFrame, PROTOCOL_VERSION, SessionError,
    SessionScope,
};
use machina_platform::{
    AuthSecret, ClientRole, ExecutionHost, HandshakeConfig, LocalEndpoint, LocalStream, MuxConfig,
    PacketClient, PacketStatus, ResponsePacket, RpcOperation, client_handshake,
};
use std::{
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncWrite},
    sync::oneshot,
};

#[derive(Clone)]
pub struct TransportClientConfig {
    pub expected_host: ExecutionHost,
    pub secret: AuthSecret,
    pub role: ClientRole,
    pub max_frame_bytes: usize,
    pub handshake_timeout: Duration,
    pub write_timeout: Duration,
    pub max_in_flight: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReconnectOutcome {
    pub server_id: String,
    pub same_server: bool,
}

/// Client bound to one execution host identity. Never replays a mutation automatically.
pub struct TransportClient {
    endpoint: Option<LocalEndpoint>,
    config: TransportClientConfig,
    connection: Mutex<Option<Arc<PacketClient>>>,
    last_server_id: Mutex<Option<String>>,
}

impl TransportClient {
    pub async fn connect(
        endpoint: LocalEndpoint,
        config: TransportClientConfig,
    ) -> Result<Self, SessionError> {
        let client = Self {
            endpoint: Some(endpoint),
            config,
            connection: Mutex::new(None),
            last_server_id: Mutex::new(None),
        };
        client.reconnect().await?;
        Ok(client)
    }

    pub async fn from_stream<S>(
        mut stream: S,
        config: TransportClientConfig,
    ) -> Result<Self, SessionError>
    where
        S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    {
        let receipt = client_handshake(
            &mut stream,
            &HandshakeConfig {
                protocol_version: PROTOCOL_VERSION,
                expected_host: config.expected_host.clone(),
                secret: config.secret.clone(),
                role: config.role,
                timeout: config.handshake_timeout,
            },
        )
        .await
        .map_err(map_transport_error)?;
        let server_id = receipt.server_id.clone();
        let pkt_client = Arc::new(PacketClient::new(
            stream,
            receipt,
            MuxConfig {
                max_frame_bytes: config.max_frame_bytes,
                write_timeout: config.write_timeout,
                max_in_flight: config.max_in_flight,
            },
        ));
        Ok(Self {
            endpoint: None,
            config,
            connection: Mutex::new(Some(pkt_client)),
            last_server_id: Mutex::new(Some(server_id)),
        })
    }

    pub async fn reconnect(&self) -> Result<ReconnectOutcome, SessionError> {
        let endpoint = self.endpoint.clone().ok_or(SessionError::Unavailable)?;
        let mut stream = LocalStream::connect(&endpoint)
            .await
            .map_err(map_transport_error)?;
        let receipt = client_handshake(
            &mut stream,
            &HandshakeConfig {
                protocol_version: PROTOCOL_VERSION,
                expected_host: self.config.expected_host.clone(),
                secret: self.config.secret.clone(),
                role: self.config.role,
                timeout: self.config.handshake_timeout,
            },
        )
        .await
        .map_err(map_transport_error)?;
        let server_id = receipt.server_id.clone();
        let pkt_client = Arc::new(PacketClient::new(
            stream,
            receipt,
            MuxConfig {
                max_frame_bytes: self.config.max_frame_bytes,
                write_timeout: self.config.write_timeout,
                max_in_flight: self.config.max_in_flight,
            },
        ));
        let same_server = {
            let mut last = self
                .last_server_id
                .lock()
                .map_err(|_| SessionError::Unavailable)?;
            let matched = last.as_deref() == Some(server_id.as_str());
            *last = Some(server_id.clone());
            matched
        };
        let previous = self
            .connection
            .lock()
            .map_err(|_| SessionError::Unavailable)?
            .replace(pkt_client);
        if let Some(old) = previous {
            old.shutdown();
        }
        Ok(ReconnectOutcome {
            server_id,
            same_server,
        })
    }

    pub fn disconnect(&self) {
        let previous = self
            .connection
            .lock()
            .ok()
            .and_then(|mut guard| guard.take());
        if let Some(old) = previous {
            old.shutdown();
        }
    }

    #[must_use]
    pub fn server_id(&self) -> Option<String> {
        self.last_server_id
            .lock()
            .ok()
            .and_then(|guard| guard.clone())
    }

    pub async fn next_cancellable(
        &self,
        scope: &SessionScope,
        after: u32,
        cancel: oneshot::Receiver<()>,
    ) -> Result<EventFrame, SessionError> {
        if !execution_host_matches(&scope.host, &self.config.expected_host) {
            return Err(SessionError::Stale);
        }
        let payload = serde_json::to_vec(&NextRequestPayload {
            scope: scope.clone(),
            after,
        })
        .map_err(|_| SessionError::Invalid)?;
        let conn = self.current_connection()?;
        let response = conn
            .request_cancellable(RpcOperation::Next, payload, cancel)
            .await
            .map_err(map_transport_error)?;
        let frame: EventFrame = decode_response(response, &self.config.expected_host)?;
        if !frame.is_next(scope, after) {
            return Err(SessionError::Stale);
        }
        Ok(frame)
    }

    fn current_connection(&self) -> Result<Arc<PacketClient>, SessionError> {
        self.connection
            .lock()
            .map_err(|_| SessionError::Unavailable)?
            .clone()
            .filter(|conn| !conn.is_closed())
            .ok_or(SessionError::Unavailable)
    }
}

impl AgentCatalog for TransportClient {
    async fn discover(&self, query: CatalogQuery) -> Result<CatalogReply, SessionError> {
        if !execution_host_matches(&query.host, &self.config.expected_host) {
            return Err(SessionError::Stale);
        }
        let payload = serde_json::to_vec(&query).map_err(|_| SessionError::Invalid)?;
        let conn = self.current_connection()?;
        let response = conn
            .request(RpcOperation::Discover, payload)
            .await
            .map_err(map_transport_error)?;
        let reply: CatalogReply = decode_response(response, &self.config.expected_host)?;
        if reply.query != query {
            return Err(SessionError::Stale);
        }
        Ok(reply)
    }
}

impl HostChannel for TransportClient {
    async fn submit(&self, command: CommandFrame) -> Result<(), SessionError> {
        if !execution_host_matches(&command.scope.host, &self.config.expected_host) {
            return Err(SessionError::Stale);
        }
        let payload = serde_json::to_vec(&command).map_err(|_| SessionError::Invalid)?;
        let conn = self.current_connection()?;
        let response = conn
            .request(RpcOperation::Submit, payload)
            .await
            .map_err(map_transport_error)?;
        decode_response::<()>(response, &self.config.expected_host)
    }

    async fn next(&self, scope: &SessionScope, after: u32) -> Result<EventFrame, SessionError> {
        let (_tx, rx) = oneshot::channel();
        self.next_cancellable(scope, after, rx).await
    }
}

fn decode_response<T: serde::de::DeserializeOwned>(
    response: ResponsePacket,
    expected_host: &ExecutionHost,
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
