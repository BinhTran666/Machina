//! Host-local profile registry with deterministic opaque handles and safe aliases.
//!
//! An in-memory [`ProfileRegistry::default`] only tracks ownership digests seen
//! during its own lifetime. Cross-restart collision detection and recovered-handle
//! authorization require hydrating persisted [`SavedProfileOwner`] bindings via
//! [`ProfileRegistry::restore_saved_owner`] and passing the saved owner digest into
//! [`super::selection::SessionAuthority::RecoveredSession`] (or requiring explicit
//! reselection via [`super::selection::SessionAuthority::NewSession`]).
use super::handle_hash::{ProfileOwnerDigest, derive_owner_digest, profile_id_from_digest};
use machina_acp_runtime::Tools;
use machina_domain::session as domain;
use machina_ipc_protocol::{Capabilities, ExecutionHost, ProfileId, ProviderId, SessionError};
use std::{collections::HashMap, fmt, num::NonZeroU32};

const MAX_SAFE_LABEL_CHARS: usize = 48;
const MIN_TOKEN_LIKE_LEN: usize = 24;

/// Distinct host-local isolation model for each coding agent integration.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum ProfileKind {
    /// OpenCode selects an underlying model provider rather than one account status.
    ProviderChoice,
    /// Antigravity CLI shares one login across the execution host.
    SharedHostLogin,
    /// Claude Code isolates sessions by named CLI profile.
    NamedProfile,
    /// Codex CLI isolates sessions by account home directory on the execution host.
    AccountHome,
    /// Any additional or custom integration registered by the host.
    Custom,
}

/// Host-supplied profile specification. Secret paths and raw identities stay
/// on the execution host and are redacted from `Debug` output.
#[derive(Clone)]
pub struct ProfileSpec {
    pub(super) host: ExecutionHost,
    pub(super) provider_id: ProviderId,
    pub(super) kind: ProfileKind,
    pub(super) host_identity: String,
    pub(super) requested_label: String,
    pub(super) is_default: bool,
    pub(super) tools: Tools,
    pub(super) policy: Capabilities,
}

impl fmt::Debug for ProfileSpec {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ProfileSpec")
            .field("host", &self.host)
            .field("provider_id", &self.provider_id)
            .field("kind", &self.kind)
            .field("host_identity", &"<redacted>")
            .field("is_default", &self.is_default)
            .field("tools", &"<redacted>")
            .field("policy", &self.policy)
            .finish()
    }
}

impl ProfileSpec {
    /// Creates a new profile specification after validating the host-local identity key.
    ///
    /// # Errors
    /// Returns [`SessionError::Invalid`] if `host_identity` is empty, has surrounding
    /// whitespace, exceeds 256 UTF-8 bytes, or contains control characters.
    pub fn new(
        host: ExecutionHost,
        provider_id: ProviderId,
        kind: ProfileKind,
        host_identity: impl Into<String>,
    ) -> Result<Self, SessionError> {
        let host_identity = host_identity.into();
        if host_identity.is_empty()
            || host_identity.len() > 256
            || host_identity.trim() != host_identity
            || host_identity.chars().any(char::is_control)
        {
            return Err(SessionError::Invalid);
        }
        Ok(Self {
            host,
            provider_id,
            kind,
            host_identity,
            requested_label: String::new(),
            is_default: false,
            tools: Tools::default(),
            policy: Capabilities::default(),
        })
    }

    #[must_use]
    pub fn with_label(mut self, label: impl Into<String>) -> Self {
        self.requested_label = label.into();
        self
    }

    #[must_use]
    pub fn with_default(mut self, is_default: bool) -> Self {
        self.is_default = is_default;
        self
    }

    #[must_use]
    pub fn with_tools(mut self, tools: Tools) -> Self {
        self.tools = tools;
        self
    }

    #[must_use]
    pub fn with_policy(mut self, policy: Capabilities) -> Self {
        self.policy = policy;
        self
    }
}

/// Durable host-local binding persisted by `#22`/`#27` and restored on startup
/// so a fresh [`ProfileRegistry`] detects collisions against prior or retired handles
/// without storing raw host identities.
#[derive(Clone, PartialEq, Eq)]
pub struct SavedProfileOwner {
    pub host: ExecutionHost,
    pub provider_id: ProviderId,
    pub profile_id: ProfileId,
    pub owner_digest: ProfileOwnerDigest,
}

impl fmt::Debug for SavedProfileOwner {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SavedProfileOwner")
            .field("host", &self.host)
            .field("provider_id", &self.provider_id)
            .field("profile_id", &self.profile_id)
            .field("owner_digest", &self.owner_digest)
            .finish()
    }
}

/// Registered host-local profile paired with its opaque handle, redacted ownership
/// digest, and safe display alias.
#[derive(Clone)]
pub struct RegisteredProfile {
    pub id: ProfileId,
    pub host: ExecutionHost,
    pub provider_id: ProviderId,
    pub kind: ProfileKind,
    pub label: String,
    pub is_default: bool,
    pub owner_digest: ProfileOwnerDigest,
    pub(super) tools: Tools,
    pub policy: Capabilities,
}

impl fmt::Debug for RegisteredProfile {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RegisteredProfile")
            .field("id", &self.id)
            .field("host", &self.host)
            .field("provider_id", &self.provider_id)
            .field("kind", &self.kind)
            .field("label", &self.label)
            .field("is_default", &self.is_default)
            .field("owner_digest", &self.owner_digest)
            .field("tools", &"<redacted>")
            .field("policy", &self.policy)
            .finish()
    }
}

impl RegisteredProfile {
    #[must_use]
    pub fn tools(&self) -> &Tools {
        &self.tools
    }
}

/// Returns the expected host profile isolation kind for the four built-in integrations.
#[must_use]
pub fn expected_profile_kind(provider_id: &ProviderId) -> Option<ProfileKind> {
    match provider_id.0.as_str() {
        "opencode" => Some(ProfileKind::ProviderChoice),
        "agy" => Some(ProfileKind::SharedHostLogin),
        "claude" => Some(ProfileKind::NamedProfile),
        "codex" => Some(ProfileKind::AccountHome),
        _ => None,
    }
}

fn looks_like_token(label: &str) -> bool {
    let lower = label.to_ascii_lowercase();
    if lower.contains("bearer ")
        || lower.starts_with("sk-")
        || lower.starts_with("ghp_")
        || lower.starts_with("gho_")
    {
        return true;
    }
    lower.split_whitespace().any(|word| {
        word.len() >= MIN_TOKEN_LIKE_LEN
            && word.bytes().any(|b| b.is_ascii_alphabetic())
            && word.bytes().any(|b| b.is_ascii_digit())
    })
}

/// Sanitizes a user-facing profile alias so emails, paths, URLs, and tokens never leak.
#[must_use]
pub fn sanitize_profile_label(raw: &str, profile_id: ProfileId, is_default: bool) -> String {
    let trimmed = raw.trim();
    let forbidden_char = |ch: char| {
        ch.is_control()
            || matches!(
                ch,
                '@' | '/' | '\\' | '~' | ':' | '=' | '?' | '&' | '\n' | '\r'
            )
    };
    let rejected = trimmed.is_empty()
        || trimmed.chars().count() > MAX_SAFE_LABEL_CHARS
        || trimmed.contains("://")
        || trimmed.chars().any(forbidden_char)
        || looks_like_token(trimmed);
    if rejected {
        if is_default {
            "Default".to_owned()
        } else {
            format!("Profile {}", profile_id.0)
        }
    } else {
        trimmed.to_owned()
    }
}

type IdentityKey = (
    domain::ExecutionHost,
    domain::ProviderId,
    ProfileOwnerDigest,
);
type EntryKey = (domain::ExecutionHost, domain::ProviderId, NonZeroU32);
type HostProviderKey = (domain::ExecutionHost, domain::ProviderId);

/// In-memory host-local profile handle allocator that derives order-independent
/// handles via SHA-256 and retains ownership digests for this registry lifetime
/// (plus any persisted bindings hydrated via [`Self::restore_saved_owner`]).
/// Raw `host_identity` values are never retained after hashing.
#[derive(Default)]
pub struct ProfileRegistry {
    handles: HashMap<IdentityKey, ProfileId>,
    id_owners: HashMap<EntryKey, ProfileOwnerDigest>,
    entries: HashMap<EntryKey, RegisteredProfile>,
    insertion_order: Vec<EntryKey>,
}

impl ProfileRegistry {
    /// Hydrates a persisted `(host, provider, profile_id) <-> owner_digest` binding
    /// into this registry so subsequent registrations cannot alias a saved or retired handle.
    ///
    /// # Errors
    /// Returns [`SessionError::Conflict`] if `profile_id` is already bound to a different
    /// owner digest or if `owner_digest` is already bound to a different `profile_id`.
    pub fn restore_saved_owner(&mut self, saved: SavedProfileOwner) -> Result<(), SessionError> {
        let domain_host: domain::ExecutionHost = (&saved.host).into();
        let entry_key: EntryKey = (
            domain_host.clone(),
            saved.provider_id.0.clone(),
            saved.profile_id.0,
        );
        let identity_key: IdentityKey = (domain_host, saved.provider_id.0, saved.owner_digest);

        if let Some(existing_owner) = self.id_owners.get(&entry_key)
            && *existing_owner != saved.owner_digest
        {
            return Err(SessionError::Conflict);
        }
        if let Some(existing_id) = self.handles.get(&identity_key)
            && *existing_id != saved.profile_id
        {
            return Err(SessionError::Conflict);
        }

        self.id_owners.insert(entry_key, saved.owner_digest);
        self.handles.insert(identity_key, saved.profile_id);
        Ok(())
    }

    /// Registers or updates a host-local profile and returns its stable opaque handle.
    ///
    /// # Errors
    /// Returns [`SessionError::Invalid`] if the profile kind contradicts the provider's
    /// isolation model, or [`SessionError::Conflict`] if a second active `SharedHostLogin`
    /// is registered for the same host/provider or if the derived handle collides with
    /// another active, retired, or hydrated owner digest.
    pub fn register(&mut self, spec: ProfileSpec) -> Result<ProfileId, SessionError> {
        if let Some(expected) = expected_profile_kind(&spec.provider_id)
            && spec.kind != expected
        {
            return Err(SessionError::Invalid);
        }

        let domain_host: domain::ExecutionHost = (&spec.host).into();
        let owner_digest = derive_owner_digest(
            &domain_host,
            &spec.provider_id.0,
            spec.kind,
            &spec.host_identity,
        );
        let identity_key: IdentityKey = (
            domain_host.clone(),
            spec.provider_id.0.clone(),
            owner_digest,
        );

        let existing_id = self.handles.get(&identity_key).copied();
        if spec.kind == ProfileKind::SharedHostLogin {
            let shared_conflict = self.entries.values().any(|entry| {
                let entry_host: domain::ExecutionHost = (&entry.host).into();
                entry_host == domain_host
                    && entry.provider_id == spec.provider_id
                    && Some(entry.id) != existing_id
            });
            if shared_conflict {
                return Err(SessionError::Conflict);
            }
        }

        let profile_id = existing_id.unwrap_or_else(|| profile_id_from_digest(owner_digest));
        let entry_key: EntryKey = (domain_host, spec.provider_id.0.clone(), profile_id.0);
        if let Some(existing_owner) = self.id_owners.get(&entry_key)
            && *existing_owner != owner_digest
        {
            return Err(SessionError::Conflict);
        }
        self.handles.insert(identity_key, profile_id);
        self.id_owners.insert(entry_key.clone(), owner_digest);

        let label = sanitize_profile_label(&spec.requested_label, profile_id, spec.is_default);
        let registered = RegisteredProfile {
            id: profile_id,
            host: spec.host,
            provider_id: spec.provider_id,
            kind: spec.kind,
            label,
            is_default: spec.is_default,
            owner_digest,
            tools: spec.tools,
            policy: spec.policy,
        };
        if !self.entries.contains_key(&entry_key) {
            self.insertion_order.push(entry_key.clone());
        }
        self.entries.insert(entry_key, registered);
        Ok(profile_id)
    }

    /// Removes an active profile entry while preserving the historical handle mapping
    /// so its numeric handle can never be reassigned to a different identity.
    #[must_use]
    pub fn remove(
        &mut self,
        host: &ExecutionHost,
        provider_id: &ProviderId,
        profile_id: ProfileId,
    ) -> Option<RegisteredProfile> {
        let key: EntryKey = (host.into(), provider_id.0.clone(), profile_id.0);
        self.insertion_order.retain(|existing| existing != &key);
        self.entries.remove(&key)
    }

    #[must_use]
    pub fn get(
        &self,
        host: &ExecutionHost,
        provider_id: &ProviderId,
        profile_id: ProfileId,
    ) -> Option<&RegisteredProfile> {
        let key: EntryKey = (host.into(), provider_id.0.clone(), profile_id.0);
        self.entries.get(&key)
    }

    #[must_use]
    pub fn list_for_host(&self, host: &ExecutionHost) -> Vec<RegisteredProfile> {
        let target: domain::ExecutionHost = host.into();
        self.insertion_order
            .iter()
            .filter(|(entry_host, _, _)| entry_host == &target)
            .filter_map(|key| self.entries.get(key).cloned())
            .collect()
    }

    #[must_use]
    pub fn host_provider_key(host: &ExecutionHost, provider_id: &ProviderId) -> HostProviderKey {
        (host.into(), provider_id.0.clone())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restore_saved_owner_rejects_conflicting_active_or_retired_identity()
    -> Result<(), SessionError> {
        let mut registry = ProfileRegistry::default();
        let host = ExecutionHost::Windows {};
        let provider =
            ProviderId(domain::ProviderId::new("claude").map_err(|_| SessionError::Invalid)?);
        let domain_host: domain::ExecutionHost = (&host).into();
        let actual_owner = derive_owner_digest(
            &domain_host,
            &provider.0,
            ProfileKind::NamedProfile,
            "new-identity",
        );
        let target_id = profile_id_from_digest(actual_owner);
        let conflicting_owner = ProfileOwnerDigest::from_bytes([0xAB; 32]);

        registry.restore_saved_owner(SavedProfileOwner {
            host: host.clone(),
            provider_id: provider.clone(),
            profile_id: target_id,
            owner_digest: conflicting_owner,
        })?;
        // Same owner digest is idempotent; a different owner or handle is rejected.
        registry.restore_saved_owner(SavedProfileOwner {
            host: host.clone(),
            provider_id: provider.clone(),
            profile_id: target_id,
            owner_digest: conflicting_owner,
        })?;
        let spec = ProfileSpec::new(host, provider, ProfileKind::NamedProfile, "new-identity")?;
        assert_eq!(registry.register(spec), Err(SessionError::Conflict));
        Ok(())
    }
}
