//! Native launch configuration. Webviews cannot choose endpoints or credentials.
use crate::{AgentHostBridge, BridgeFuture, HostBridgeState, RemoteHostBridge};
use machina_ipc_protocol::{
    CatalogQuery, CatalogReply, CommandFrame, EventFrame, HostSessionSnapshot, PROTOCOL_VERSION,
    SessionError, SessionScope,
};
use machina_platform::{
    AuthSecret, ClientRole, DEFAULT_MAX_FRAME_BYTES, ExecutionHost, HandshakeConfig, LocalEndpoint,
    LocalStream, MuxConfig, PacketClient, TransportError, client_handshake,
};
use std::{path::Path, sync::Arc, time::Duration};
use tokio::sync::{Mutex, oneshot};

struct Connection {
    endpoint: LocalEndpoint,
    handshake: HandshakeConfig,
    client: Mutex<Option<Arc<PacketClient>>>,
    bridge: RemoteHostBridge,
}

impl HostBridgeState {
    pub fn configured() -> Result<Self, TransportError> {
        let raw = std::env::var("MACHINA_ENDPOINT").map_err(|_| TransportError::InvalidFrame)?;
        let file = std::env::var_os("MACHINA_SECRET_FILE").ok_or(TransportError::Unauthorized)?;
        Self::local(LocalEndpoint::from_raw(raw)?, Path::new(&file))
    }

    pub fn local(endpoint: LocalEndpoint, file: &Path) -> Result<Self, TransportError> {
        if !file.is_absolute() {
            return Err(TransportError::Unauthorized);
        }
        let expected_host = if cfg!(windows) {
            ExecutionHost::Windows
        } else if cfg!(target_os = "macos") {
            ExecutionHost::MacOS
        } else if let Some(distro) = std::env::var_os("WSL_DISTRO_NAME") {
            ExecutionHost::Wsl(
                machina_platform::DistroId::new(
                    distro
                        .into_string()
                        .map_err(|_| TransportError::HostMismatch)?,
                )
                .map_err(|_| TransportError::HostMismatch)?,
            )
        } else {
            ExecutionHost::Linux
        };
        Ok(Self::new(Arc::new(Connection {
            endpoint,
            handshake: HandshakeConfig {
                protocol_version: PROTOCOL_VERSION,
                expected_host,
                secret: AuthSecret::read_private_file(file)?,
                role: ClientRole::Shell,
                timeout: Duration::from_secs(5),
            },
            client: Mutex::new(None),
            bridge: RemoteHostBridge::new(DEFAULT_MAX_FRAME_BYTES),
        })))
    }
}

impl Connection {
    // Reconnect only on a new call. Never repeat a request with uncertain delivery.
    async fn connected(
        &self,
        host: &machina_ipc_protocol::ExecutionHost,
    ) -> Result<&RemoteHostBridge, SessionError> {
        if ExecutionHost::from(host) != self.handshake.expected_host {
            return Err(SessionError::Unavailable);
        }
        let mut slot = self.client.lock().await;
        if slot.as_ref().is_none_or(|c| c.is_closed()) {
            let mut stream = LocalStream::connect(&self.endpoint)
                .await
                .map_err(crate::bridge::map_transport_error)?;
            let receipt = client_handshake(&mut stream, &self.handshake)
                .await
                .map_err(crate::bridge::map_transport_error)?;
            let client = Arc::new(PacketClient::new(
                stream,
                receipt,
                MuxConfig {
                    max_frame_bytes: DEFAULT_MAX_FRAME_BYTES,
                    write_timeout: Duration::from_secs(5),
                    max_in_flight: 128,
                },
            ));
            self.bridge
                .register(self.handshake.expected_host.clone(), client.clone());
            *slot = Some(client);
        }
        Ok(&self.bridge)
    }
}

impl AgentHostBridge for Connection {
    fn discover(&self, query: CatalogQuery) -> BridgeFuture<'_, CatalogReply> {
        Box::pin(async move { self.connected(&query.host).await?.discover(query).await })
    }
    fn submit(&self, frame: CommandFrame) -> BridgeFuture<'_, ()> {
        Box::pin(async move { self.connected(&frame.scope.host).await?.submit(frame).await })
    }
    fn next(
        &self,
        scope: SessionScope,
        after: u32,
        cancel: oneshot::Receiver<()>,
    ) -> BridgeFuture<'_, EventFrame> {
        Box::pin(async move {
            self.connected(&scope.host)
                .await?
                .next(scope, after, cancel)
                .await
        })
    }
    fn snapshot(&self, scope: SessionScope) -> BridgeFuture<'_, HostSessionSnapshot> {
        Box::pin(async move { self.connected(&scope.host).await?.snapshot(scope).await })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use machina_ipc_protocol::{AttemptId, DistroId, WorktreeId};

    #[cfg(windows)]
    #[tokio::test]
    async fn local_windows_connection_rejects_wsl_discovery_before_connecting()
    -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let secret = dir.path().join("secret");
        AuthSecret::generate()?.write_private_file(&secret)?;
        let endpoint = LocalEndpoint::ephemeral(dir.path(), "wsl-reject")?;
        let state = HostBridgeState::local(endpoint, &secret)?;
        let err = state
            .discover(CatalogQuery {
                protocol_version: machina_ipc_protocol::ProtocolVersion,
                host: machina_ipc_protocol::ExecutionHost::Wsl {
                    distro: DistroId::try_from("Ubuntu".to_owned())
                        .map_err(|_| "invalid distro")?,
                },
                worktree_id: WorktreeId::try_from("project".to_owned())
                    .map_err(|_| "invalid worktree")?,
                attempt_id: AttemptId::try_from("p1".to_owned()).map_err(|_| "invalid attempt")?,
            })
            .await
            .err()
            .ok_or("expected WSL discovery to fail on native Windows connection")?;
        assert_eq!(err, SessionError::Unavailable);
        Ok(())
    }
}
