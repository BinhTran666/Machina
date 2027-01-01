//! Concurrent host-scoped agent catalog service implementing [`AgentCatalog`].
use super::{
    AgentCatalog,
    handle_hash::ProfileOwnerDigest,
    login::{LoginHandoff, LoginTracker, login_command_for},
    probe::{CatalogProbe, ProbeRequest, build_catalog_entry, build_failed_entry},
    profiles::{ProfileRegistry, ProfileSpec, RegisteredProfile, SavedProfileOwner},
    selection::{LaunchSelection, SessionAuthority, ValidatedLaunch, validate_launch_selection},
};
use machina_acp_runtime::Failure;
use machina_domain::session as domain;
use machina_ipc_protocol::{
    AttemptId, CatalogEntry, CatalogQuery, CatalogReply, ExecutionHost, ProfileId, ProtocolVersion,
    ProviderId, SessionError, WorktreeId,
};
use std::{
    collections::HashMap,
    future::{Future, poll_fn},
    pin::Pin,
    sync::Mutex,
    task::Poll,
    time::Duration,
};
use tokio::sync::watch;

type ScopeKey = (domain::ExecutionHost, domain::WorktreeId);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum AttemptStatus {
    Active,
    Superseded,
    Disconnected,
}

struct ActiveDiscovery {
    attempt_id: AttemptId,
    sender: watch::Sender<AttemptStatus>,
}

#[derive(Default)]
struct CatalogState {
    registry: ProfileRegistry,
    discoveries: HashMap<ScopeKey, ActiveDiscovery>,
    latest_replies: HashMap<ScopeKey, CatalogReply>,
    logins: LoginTracker,
}

impl CatalogState {
    fn validate(
        &self,
        selection: &LaunchSelection,
        authority: SessionAuthority<'_>,
    ) -> Result<(&RegisteredProfile, ValidatedLaunch), SessionError> {
        let scope_key: ScopeKey = (
            (&selection.query.host).into(),
            selection.query.worktree_id.0.clone(),
        );
        let reply = self
            .latest_replies
            .get(&scope_key)
            .ok_or(SessionError::Stale)?;
        let active_attempt = self
            .discoveries
            .get(&scope_key)
            .map(|entry| &entry.attempt_id);
        let profile = self
            .registry
            .get(
                &selection.query.host,
                &selection.provider_id,
                selection.profile_id,
            )
            .ok_or(SessionError::Stale)?;
        if self
            .logins
            .is_profile_pending(&profile.host, &profile.provider_id, profile.id)
        {
            return Err(SessionError::Conflict);
        }
        let launch = validate_launch_selection(
            reply,
            selection,
            active_attempt,
            profile.kind,
            profile.owner_digest,
            authority,
        )?;
        Ok((profile, launch))
    }

    fn invalidate_host(&mut self, host: &ExecutionHost, status: AttemptStatus) {
        let target: domain::ExecutionHost = host.into();
        self.discoveries.retain(|(entry_host, _), discovery| {
            if entry_host == &target {
                let _sent = discovery.sender.send(status);
                return false;
            }
            true
        });
        self.latest_replies
            .retain(|(entry_host, _), _| entry_host != &target);
    }
}

/// Host-local catalog service isolating discovery attempts, timeouts, logins,
/// and cached replies per `(host, worktree)`.
pub struct HostAgentCatalog<P: CatalogProbe> {
    probe: P,
    probe_budget: Duration,
    state: Mutex<CatalogState>,
}

impl<P: CatalogProbe> HostAgentCatalog<P> {
    /// Resolve the exact local tools and current catalog evidence under one lock.
    /// The discovery attempt and the new session attempt are independent IDs.
    pub(crate) fn launch_profile(
        &self,
        scope: &machina_ipc_protocol::SessionScope,
    ) -> Result<(RegisteredProfile, ValidatedLaunch), SessionError> {
        let state = self.state.lock().map_err(|_| SessionError::Unavailable)?;
        let key = ((&scope.host).into(), scope.worktree_id.0.clone());
        let reply = state.latest_replies.get(&key).ok_or(SessionError::Stale)?;
        let (profile, launch) = state.validate(
            &LaunchSelection {
                query: reply.query.clone(),
                provider_id: scope.provider_id.clone(),
                profile_id: scope.profile_id,
                model: None,
            },
            SessionAuthority::NewSession,
        )?;
        Ok((profile.clone(), launch))
    }

    #[must_use]
    pub fn new(probe: P, probe_budget: Duration) -> Self {
        Self {
            probe,
            probe_budget,
            state: Mutex::new(CatalogState::default()),
        }
    }

    /// Hydrates a persisted owner binding from `#22`/`#27` storage into this catalog.
    ///
    /// # Errors
    /// Returns [`SessionError::Conflict`] if the saved handle or owner digest conflicts
    /// with an existing or retired binding, or [`SessionError::Unavailable`] if the internal
    /// lock is poisoned.
    pub fn restore_saved_owner(&self, saved: SavedProfileOwner) -> Result<(), SessionError> {
        let mut state = self.state.lock().map_err(|_| SessionError::Unavailable)?;
        state.registry.restore_saved_owner(saved)
    }

    /// Returns the opaque host-local ownership digest for a registered profile.
    ///
    /// # Errors
    /// Returns [`SessionError::Stale`] if the profile is not registered, or
    /// [`SessionError::Unavailable`] if the internal lock is poisoned.
    pub fn owner_digest(
        &self,
        host: &ExecutionHost,
        provider_id: &ProviderId,
        profile_id: ProfileId,
    ) -> Result<ProfileOwnerDigest, SessionError> {
        let state = self.state.lock().map_err(|_| SessionError::Unavailable)?;
        state
            .registry
            .get(host, provider_id, profile_id)
            .map(|profile| profile.owner_digest)
            .ok_or(SessionError::Stale)
    }

    /// Registers a host-local profile and returns its stable opaque handle.
    ///
    /// # Errors
    /// Returns [`SessionError::Invalid`] for a mismatched profile kind,
    /// [`SessionError::Conflict`] for a duplicate `SharedHostLogin` or owner-digest collision,
    /// or [`SessionError::Unavailable`] if the internal lock is poisoned.
    pub fn register_profile(&self, spec: ProfileSpec) -> Result<ProfileId, SessionError> {
        let mut state = self.state.lock().map_err(|_| SessionError::Unavailable)?;
        let host = spec.host.clone();
        let id = state.registry.register(spec)?;
        state.invalidate_host(&host, AttemptStatus::Superseded);
        Ok(id)
    }

    /// Removes a registered profile while retiring its handle permanently.
    ///
    /// # Errors
    /// Returns [`SessionError::Unavailable`] if the internal lock is poisoned.
    pub fn remove_profile(
        &self,
        host: &ExecutionHost,
        provider_id: &ProviderId,
        profile_id: ProfileId,
    ) -> Result<bool, SessionError> {
        let mut state = self.state.lock().map_err(|_| SessionError::Unavailable)?;
        if state
            .registry
            .remove(host, provider_id, profile_id)
            .is_none()
        {
            return Ok(false);
        }
        state.logins.remove_profile(host, provider_id, profile_id);
        state.invalidate_host(host, AttemptStatus::Superseded);
        Ok(true)
    }

    /// Invalidates active discovery attempts, cached replies, and pending logins on `host`.
    pub fn disconnect_host(&self, host: &ExecutionHost) {
        let Ok(mut state) = self.state.lock() else {
            return;
        };
        state.invalidate_host(host, AttemptStatus::Disconnected);
        state.logins.disconnect_host(host);
    }

    /// Starts an external terminal login handoff for one registered profile.
    ///
    /// # Errors
    /// Returns [`SessionError::Stale`] if the profile is unknown, [`SessionError::Unsupported`]
    /// if the provider has no reviewed external login command, or [`SessionError::Unavailable`]
    /// if the internal lock is poisoned.
    pub fn begin_login(
        &self,
        host: &ExecutionHost,
        worktree_id: &WorktreeId,
        attempt_id: &AttemptId,
        provider_id: &ProviderId,
        profile_id: ProfileId,
        timeout: Duration,
    ) -> Result<LoginHandoff, SessionError> {
        let command = login_command_for(provider_id).ok_or(SessionError::Unsupported)?;
        let mut state = self.state.lock().map_err(|_| SessionError::Unavailable)?;
        let profile = state
            .registry
            .get(host, provider_id, profile_id)
            .cloned()
            .ok_or(SessionError::Stale)?;
        Ok(state.logins.begin(
            &profile,
            command,
            worktree_id.clone(),
            attempt_id.clone(),
            timeout,
        ))
    }

    /// Cancels `handoff` if it is still the active login attempt for its profile.
    ///
    /// # Errors
    /// Returns [`SessionError::Unavailable`] if the internal lock is poisoned.
    pub fn cancel_login(&self, handoff: &LoginHandoff) -> Result<(), SessionError> {
        let mut state = self.state.lock().map_err(|_| SessionError::Unavailable)?;
        state.logins.cancel(handoff);
        Ok(())
    }

    /// Runs a fresh discovery after a pending external login handoff finishes.
    ///
    /// # Errors
    /// Returns [`SessionError::Stale`] if the handoff was cancelled or superseded,
    /// [`SessionError::Timeout`] if the handoff window elapsed, or any discovery error.
    pub async fn recheck_login(
        &self,
        handoff: &LoginHandoff,
        refresh_attempt_id: AttemptId,
    ) -> Result<CatalogReply, SessionError> {
        let pending = handoff.check_pending();
        {
            let mut state = self.state.lock().map_err(|_| SessionError::Unavailable)?;
            state.logins.finish(handoff);
        }
        pending?;
        let query = CatalogQuery {
            protocol_version: ProtocolVersion,
            host: handoff.guidance.host.clone(),
            worktree_id: handoff.worktree_id.clone(),
            attempt_id: refresh_attempt_id,
        };
        self.discover(query).await
    }

    /// Validates a requested launch selection against the active discovery reply and session authority.
    ///
    /// # Errors
    /// Returns [`SessionError`] matching the exact validation failure (see [`validate_launch_selection`]).
    pub fn validate_selection(
        &self,
        selection: &LaunchSelection,
        authority: SessionAuthority<'_>,
    ) -> Result<ValidatedLaunch, SessionError> {
        let state = self.state.lock().map_err(|_| SessionError::Unavailable)?;
        state
            .validate(selection, authority)
            .map(|(_, launch)| launch)
    }
}

fn status_to_error(status: AttemptStatus) -> SessionError {
    match status {
        AttemptStatus::Active | AttemptStatus::Superseded => SessionError::Stale,
        AttemptStatus::Disconnected => SessionError::Interrupted,
    }
}

async fn poll_all_entries(
    futures: Vec<Pin<Box<dyn Future<Output = CatalogEntry> + Send + '_>>>,
) -> Vec<CatalogEntry> {
    let mut slots: Vec<Option<Pin<Box<dyn Future<Output = CatalogEntry> + Send + '_>>>> =
        futures.into_iter().map(Some).collect();
    let mut results: Vec<Option<CatalogEntry>> = (0..slots.len()).map(|_| None).collect();

    poll_fn(|cx| {
        let mut pending = false;
        for (index, slot) in slots.iter_mut().enumerate() {
            let Some(future) = slot.as_mut() else {
                continue;
            };
            match future.as_mut().poll(cx) {
                Poll::Ready(entry) => {
                    if let Some(target) = results.get_mut(index) {
                        *target = Some(entry);
                    }
                    *slot = None;
                }
                Poll::Pending => pending = true,
            }
        }
        if pending {
            Poll::Pending
        } else {
            Poll::Ready(())
        }
    })
    .await;

    results.into_iter().flatten().collect()
}

impl<P: CatalogProbe> AgentCatalog for HostAgentCatalog<P> {
    async fn discover(&self, query: CatalogQuery) -> Result<CatalogReply, SessionError> {
        let scope_key: ScopeKey = ((&query.host).into(), query.worktree_id.0.clone());
        let (sender, mut revoked) = watch::channel(AttemptStatus::Active);
        let snapshots = {
            let mut state = self.state.lock().map_err(|_| SessionError::Unavailable)?;
            if let Some(previous) = state.discoveries.insert(
                scope_key.clone(),
                ActiveDiscovery {
                    attempt_id: query.attempt_id.clone(),
                    sender,
                },
            ) {
                let _sent = previous.sender.send(AttemptStatus::Superseded);
            }
            state
                .registry
                .list_for_host(&query.host)
                .into_iter()
                .map(|profile| {
                    let pending_login = state.logins.is_profile_pending(
                        &profile.host,
                        &profile.provider_id,
                        profile.id,
                    );
                    (profile, pending_login)
                })
                .collect::<Vec<_>>()
        };

        let budget = self.probe_budget;
        let futures = snapshots
            .into_iter()
            .map(|(profile, pending_login)| {
                let probe = &self.probe;
                let request = ProbeRequest {
                    host: query.host.clone(),
                    worktree_id: query.worktree_id.clone(),
                    provider_id: profile.provider_id.clone(),
                    profile_id: profile.id,
                    kind: profile.kind,
                    tools: profile.tools().clone(),
                    budget,
                };
                Box::pin(async move {
                    let outcome = tokio::time::timeout(budget, probe.probe(request)).await;
                    match outcome {
                        Ok(Ok(observation)) => {
                            build_catalog_entry(&profile, &observation, pending_login)
                        }
                        Ok(Err(error)) => build_failed_entry(&profile, error, pending_login),
                        Err(_) => build_failed_entry(&profile, Failure::Timeout, pending_login),
                    }
                }) as Pin<Box<dyn Future<Output = CatalogEntry> + Send + '_>>
            })
            .collect::<Vec<_>>();

        let entries = tokio::select! {
            biased;
            changed = revoked.changed() => {
                let status = if changed.is_ok() { *revoked.borrow() } else { AttemptStatus::Disconnected };
                return Err(status_to_error(status));
            }
            entries = poll_all_entries(futures) => entries,
        };

        let mut state = self.state.lock().map_err(|_| SessionError::Unavailable)?;
        let is_current = state.discoveries.get(&scope_key).is_some_and(|active| {
            active.attempt_id == query.attempt_id
                && active.sender.subscribe().same_channel(&revoked)
        });
        if !is_current {
            let status = *revoked.borrow();
            return Err(status_to_error(status));
        }

        let reply = CatalogReply { query, entries };
        state.latest_replies.insert(scope_key, reply.clone());
        Ok(reply)
    }
}
