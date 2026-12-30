//! External login guidance and cancellation/timeout tracking per host profile.
use super::profiles::{ProfileKind, RegisteredProfile};
use machina_acp_runtime::AGENTS;
use machina_domain::session as domain;
use machina_ipc_protocol::{
    AttemptId, ExecutionHost, ProfileId, ProviderId, SessionError, WorktreeId,
};
use std::{collections::HashMap, num::NonZeroU32, time::Duration};
use tokio::sync::watch;

const EXTERNAL_LOGIN_INSTRUCTION: &str = "Run the command in an external terminal on the execution host outside any repository. Never paste credentials into Machina.";

/// Returns the reviewed external terminal login command from `machina-acp-runtime`.
#[must_use]
pub fn login_command_for(provider_id: &ProviderId) -> Option<&'static str> {
    AGENTS
        .iter()
        .find(|agent| agent.id == provider_id.0.as_str())
        .map(|agent| agent.login)
}

/// Safe user-facing instructions for completing sign-in outside Machina.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LoginGuidance {
    pub command: &'static str,
    pub host: ExecutionHost,
    pub provider_id: ProviderId,
    pub profile_id: ProfileId,
    pub profile_label: String,
    pub profile_kind: ProfileKind,
    pub timeout: Duration,
    pub instruction: &'static str,
}

/// Single-use handle for an external sign-in attempt bound to one host profile.
#[derive(Clone)]
pub struct LoginHandoff {
    pub guidance: LoginGuidance,
    pub worktree_id: WorktreeId,
    pub attempt_id: AttemptId,
    deadline: tokio::time::Instant,
    revoked: watch::Receiver<()>,
}

impl LoginHandoff {
    /// Returns `true` only while this handoff has not been cancelled, superseded,
    /// disconnected, or expired.
    #[must_use]
    pub fn is_pending(&self) -> bool {
        self.check_pending().is_ok()
    }

    /// Distinguishes a revoked/cancelled handoff ([`SessionError::Stale`]) from an
    /// elapsed handoff window ([`SessionError::Timeout`]).
    ///
    /// # Errors
    /// Returns [`SessionError::Stale`] if cancelled, superseded, or disconnected, or
    /// [`SessionError::Timeout`] if the login deadline elapsed.
    pub fn check_pending(&self) -> Result<(), SessionError> {
        if self.revoked.has_changed().is_err() {
            return Err(SessionError::Stale);
        }
        if tokio::time::Instant::now() >= self.deadline {
            return Err(SessionError::Timeout);
        }
        Ok(())
    }
}

type ProfileKey = (domain::ExecutionHost, domain::ProviderId, NonZeroU32);

struct ActiveLogin {
    sender: watch::Sender<()>,
    deadline: tokio::time::Instant,
}

/// Tracks active external login handoffs keyed by `(host, provider, profile)`.
#[derive(Default)]
pub struct LoginTracker {
    active: HashMap<ProfileKey, ActiveLogin>,
}

impl LoginTracker {
    #[must_use]
    pub fn begin(
        &mut self,
        profile: &RegisteredProfile,
        command: &'static str,
        worktree_id: WorktreeId,
        attempt_id: AttemptId,
        timeout: Duration,
    ) -> LoginHandoff {
        let key: ProfileKey = (
            (&profile.host).into(),
            profile.provider_id.0.clone(),
            profile.id.0,
        );
        let (sender, revoked) = watch::channel(());
        let deadline = tokio::time::Instant::now() + timeout;
        // Replacing the entry drops the previous sender, revoking any superseded login.
        self.active.insert(key, ActiveLogin { sender, deadline });
        LoginHandoff {
            guidance: LoginGuidance {
                command,
                host: profile.host.clone(),
                provider_id: profile.provider_id.clone(),
                profile_id: profile.id,
                profile_label: profile.label.clone(),
                profile_kind: profile.kind,
                timeout,
                instruction: EXTERNAL_LOGIN_INSTRUCTION,
            },
            worktree_id,
            attempt_id,
            deadline,
            revoked,
        }
    }

    /// Cancels only the exact handoff represented by `handoff`; stale cancels are ignored.
    pub fn cancel(&mut self, handoff: &LoginHandoff) {
        let key: ProfileKey = (
            (&handoff.guidance.host).into(),
            handoff.guidance.provider_id.0.clone(),
            handoff.guidance.profile_id.0,
        );
        let matches = self
            .active
            .get(&key)
            .is_some_and(|entry| entry.sender.subscribe().same_channel(&handoff.revoked));
        if matches {
            self.active.remove(&key);
        }
    }

    /// Clears a pending login after its recheck completes.
    pub fn finish(&mut self, handoff: &LoginHandoff) {
        self.cancel(handoff);
    }

    pub(super) fn remove_profile(
        &mut self,
        host: &ExecutionHost,
        provider_id: &ProviderId,
        profile_id: ProfileId,
    ) {
        self.active
            .remove(&(host.into(), provider_id.0.clone(), profile_id.0));
    }

    /// Revokes every pending login on `host` without affecting other hosts.
    pub fn disconnect_host(&mut self, host: &ExecutionHost) {
        let target: domain::ExecutionHost = host.into();
        self.active
            .retain(|(entry_host, _, _), _| entry_host != &target);
    }

    /// Returns whether the specified host profile currently has an unexpired pending login.
    #[must_use]
    pub fn is_profile_pending(
        &self,
        host: &ExecutionHost,
        provider_id: &ProviderId,
        profile_id: ProfileId,
    ) -> bool {
        let key: ProfileKey = (host.into(), provider_id.0.clone(), profile_id.0);
        self.active
            .get(&key)
            .is_some_and(|entry| tokio::time::Instant::now() < entry.deadline)
    }
}
