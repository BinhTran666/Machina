//! Exact execution-host router with no cross-host fallback and optional attempt pinning.

use crate::{
    agent_catalog::AgentCatalog,
    transport::{HostChannel, client::TransportClient, wire::to_platform_host},
};
use machina_domain::session::{AttemptId, Conversation, SessionScope as DomainScope};
use machina_ipc_protocol::{
    CatalogQuery, CatalogReply, CommandFrame, EventFrame, HostSessionSnapshot, SessionError,
    SessionScope,
};
use machina_platform::ExecutionHost;
use std::{
    collections::HashMap,
    sync::{Arc, RwLock},
};
use tokio::sync::oneshot;

/// Dispatches requests solely to the client bound to the exact execution host.
/// Missing or disconnected WSL hosts always fail with `Unavailable`.
#[derive(Default)]
pub struct HostRouter {
    clients: RwLock<HashMap<ExecutionHost, Arc<TransportClient>>>,
    attempts: RwLock<HashMap<Conversation, AttemptId>>,
}

impl HostRouter {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    pub fn register(&self, host: ExecutionHost, client: Arc<TransportClient>) {
        if let Ok(mut guard) = self.clients.write() {
            guard.insert(host, client);
        }
    }

    pub fn remove(&self, host: &ExecutionHost) {
        if let Ok(mut guard) = self.clients.write() {
            guard.remove(host);
        }
    }

    pub fn bind_attempt(&self, scope: &SessionScope) {
        let domain = DomainScope::from(scope);
        if let Ok(mut guard) = self.attempts.write() {
            guard.insert(domain.conversation, domain.attempt);
        }
    }

    pub fn client_for(&self, host: &ExecutionHost) -> Result<Arc<TransportClient>, SessionError> {
        self.clients
            .read()
            .map_err(|_| SessionError::Unavailable)?
            .get(host)
            .cloned()
            .ok_or(SessionError::Unavailable)
    }

    pub async fn next_cancellable(
        &self,
        scope: &SessionScope,
        after: u32,
        cancel: oneshot::Receiver<()>,
    ) -> Result<EventFrame, SessionError> {
        self.check_attempt(scope)?;
        let client = self.client_for(&to_platform_host(&scope.host))?;
        client.next_cancellable(scope, after, cancel).await
    }

    fn check_attempt(&self, scope: &SessionScope) -> Result<(), SessionError> {
        let domain = DomainScope::from(scope);
        let guard = self
            .attempts
            .read()
            .map_err(|_| SessionError::Unavailable)?;
        if let Some(active) = guard.get(&domain.conversation)
            && active != &domain.attempt
        {
            return Err(SessionError::Stale);
        }
        Ok(())
    }
}

impl AgentCatalog for HostRouter {
    async fn discover(&self, query: CatalogQuery) -> Result<CatalogReply, SessionError> {
        let client = self.client_for(&to_platform_host(&query.host))?;
        client.discover(query).await
    }
}

impl HostChannel for HostRouter {
    async fn submit(&self, command: CommandFrame) -> Result<(), SessionError> {
        self.check_attempt(&command.scope)?;
        let client = self.client_for(&to_platform_host(&command.scope.host))?;
        client.submit(command).await
    }

    async fn next(&self, scope: &SessionScope, after: u32) -> Result<EventFrame, SessionError> {
        self.check_attempt(scope)?;
        let client = self.client_for(&to_platform_host(&scope.host))?;
        client.next(scope, after).await
    }

    async fn snapshot(&self, scope: &SessionScope) -> Result<HostSessionSnapshot, SessionError> {
        self.check_attempt(scope)?;
        let client = self.client_for(&to_platform_host(&scope.host))?;
        client.snapshot(scope).await
    }
}
