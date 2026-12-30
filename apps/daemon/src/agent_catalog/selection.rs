//! Validated launch selection checks enforcing scope, account state, and exact models.
use super::profiles::ProfileKind;
use machina_domain::session as domain;
use machina_ipc_protocol::{
    AccountState, AttemptId, Availability, Capabilities, CatalogQuery, CatalogReply, ExecutionHost,
    ModelSelection, ProfileId, ProviderId, SessionError, WorktreeId,
};
use std::fmt;

/// Client-requested launch selection referencing a specific discovery query and profile handle.
#[derive(Clone, PartialEq, Eq)]
pub struct LaunchSelection {
    pub query: CatalogQuery,
    pub provider_id: ProviderId,
    pub profile_id: ProfileId,
    pub model: Option<ModelSelection>,
}

/// Host-validated launch configuration safe to hand to session startup.
#[derive(Clone, PartialEq, Eq)]
pub struct ValidatedLaunch {
    pub host: ExecutionHost,
    pub worktree_id: WorktreeId,
    pub provider_id: ProviderId,
    pub profile_id: ProfileId,
    pub profile_kind: ProfileKind,
    pub capabilities: Capabilities,
    pub model: Option<ModelSelection>,
    pub account_verified: bool,
    pub adapter_verified: bool,
}

impl fmt::Debug for ValidatedLaunch {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ValidatedLaunch")
            .field("host", &self.host)
            .field("worktree_id", &self.worktree_id)
            .field("provider_id", &self.provider_id)
            .field("profile_id", &self.profile_id)
            .field("profile_kind", &self.profile_kind)
            .field("capabilities", &self.capabilities)
            .field(
                "model",
                &self.model.as_ref().map(|m| (&m.model_id, &m.effort)),
            )
            .field("account_verified", &self.account_verified)
            .field("adapter_verified", &self.adapter_verified)
            .finish()
    }
}

fn check_availability(availability: &Availability) -> Result<(), SessionError> {
    match availability {
        Availability::Ready => Ok(()),
        Availability::Missing | Availability::Unavailable | Availability::Unverified => {
            Err(SessionError::Unavailable)
        }
        Availability::Incompatible | Availability::Unsupported => Err(SessionError::Unsupported),
    }
}

fn check_account(state: &AccountState) -> Result<bool, SessionError> {
    match state {
        AccountState::SignedIn => Ok(true),
        AccountState::Unsupported => Ok(false),
        AccountState::SignedOut | AccountState::Unknown => {
            Err(SessionError::AuthenticationRequired)
        }
        AccountState::Pending => Err(SessionError::Conflict),
    }
}

fn check_adapter_account(state: &AccountState) -> Result<bool, SessionError> {
    match state {
        AccountState::SignedIn => Ok(true),
        AccountState::Unknown | AccountState::Unsupported => Ok(false),
        AccountState::SignedOut => Err(SessionError::AuthenticationRequired),
        AccountState::Pending => Err(SessionError::Conflict),
    }
}

fn check_model_selection(
    capabilities: Capabilities,
    models: &[machina_ipc_protocol::ModelOption],
    requested: Option<&ModelSelection>,
) -> Result<Option<ModelSelection>, SessionError> {
    if !capabilities.model_selection {
        return match requested {
            None => Ok(None),
            Some(_) => Err(SessionError::Unsupported),
        };
    }

    if models.is_empty() {
        return Err(SessionError::Unavailable);
    }
    let Some(chosen) = requested else {
        return Err(SessionError::Invalid);
    };
    let Some(listed) = models
        .iter()
        .find(|entry| entry.model_id == chosen.model_id)
    else {
        return Err(SessionError::Unsupported);
    };
    if let Some(effort) = &chosen.effort
        && (!capabilities.effort || !listed.efforts.contains(effort))
    {
        return Err(SessionError::Unsupported);
    }
    Ok(Some(chosen.clone()))
}

/// Validates a launch selection against the active catalog reply and optional existing session.
///
/// # Errors
/// Returns:
/// - [`SessionError::Stale`] if the query/attempt does not match the active reply or the profile
///   is absent from the reply.
/// - [`SessionError::Conflict`] if `existing_session` differs in host, worktree, provider, or
///   profile, or if a login handoff is currently pending.
/// - [`SessionError::Unavailable`] if CLI, adapter, or required model list is unavailable.
/// - [`SessionError::Unsupported`] if CLI/adapter is incompatible or the requested model/effort
///   is not advertised.
/// - [`SessionError::AuthenticationRequired`] if account or adapter authentication is signed out
///   or unverified where verification is required.
/// - [`SessionError::Invalid`] if model selection is required by capabilities but omitted.
pub fn validate_launch_selection(
    reply: &CatalogReply,
    selection: &LaunchSelection,
    active_attempt: Option<&AttemptId>,
    profile_kind: ProfileKind,
    existing_session: Option<&domain::Conversation>,
) -> Result<ValidatedLaunch, SessionError> {
    if selection.query != reply.query || active_attempt != Some(&reply.query.attempt_id) {
        return Err(SessionError::Stale);
    }

    if let Some(existing) = existing_session {
        let target_host: domain::ExecutionHost = (&reply.query.host).into();
        let same_identity = existing.host == target_host
            && existing.worktree == reply.query.worktree_id.0
            && existing.provider == selection.provider_id.0
            && existing.profile.0 == selection.profile_id.0;
        if !same_identity {
            return Err(SessionError::Conflict);
        }
    }

    let Some(entry) = reply.entries.iter().find(|entry| {
        entry.provider_id == selection.provider_id && entry.profile_id == selection.profile_id
    }) else {
        return Err(SessionError::Stale);
    };

    check_availability(&entry.installation)?;
    check_availability(&entry.adapter)?;
    let account_verified = check_account(&entry.account)?;
    let adapter_verified = check_adapter_account(&entry.adapter_account)?;
    let model = check_model_selection(entry.capabilities, &entry.models, selection.model.as_ref())?;

    Ok(ValidatedLaunch {
        host: reply.query.host.clone(),
        worktree_id: reply.query.worktree_id.clone(),
        provider_id: entry.provider_id.clone(),
        profile_id: entry.profile_id,
        profile_kind,
        capabilities: entry.capabilities,
        model,
        account_verified,
        adapter_verified,
    })
}
