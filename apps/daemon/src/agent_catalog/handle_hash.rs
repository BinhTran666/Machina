//! Deterministic, domain-separated `ProfileId` and owner digest derivation
//! backed by the workspace `sha2` crate so profile identities never depend on
//! registration order or leak raw host identities.
use super::profiles::ProfileKind;
use machina_domain::session as domain;
use machina_ipc_protocol::ProfileId;
use sha2::{Digest, Sha256};
use std::{fmt, num::NonZeroU32};

const DOMAIN_TAG: &[u8] = b"machina.agent_catalog.profile_id.v1\0";

/// Opaque 256-bit ownership digest bound to `(host, provider, kind, host_identity)`.
/// Execution-host only: persist alongside recovered conversations in `#22`/`#27`
/// so restarts can verify recovered `ProfileId` handles without storing raw paths.
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub struct ProfileOwnerDigest([u8; 32]);

impl ProfileOwnerDigest {
    #[must_use]
    pub const fn from_bytes(bytes: [u8; 32]) -> Self {
        Self(bytes)
    }

    #[must_use]
    pub const fn as_bytes(&self) -> &[u8; 32] {
        &self.0
    }
}

impl fmt::Debug for ProfileOwnerDigest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("ProfileOwnerDigest(<redacted>)")
    }
}

fn push_len_prefixed(hasher: &mut Sha256, bytes: &[u8]) {
    hasher.update((bytes.len() as u64).to_be_bytes());
    hasher.update(bytes);
}

fn hash_host(hasher: &mut Sha256, host: &domain::ExecutionHost) {
    match host {
        domain::ExecutionHost::Windows => hasher.update([1u8]),
        domain::ExecutionHost::MacOS => hasher.update([2u8]),
        domain::ExecutionHost::Linux => hasher.update([3u8]),
        domain::ExecutionHost::Wsl(distro) => {
            hasher.update([4u8]);
            push_len_prefixed(hasher, distro.as_str().as_bytes());
        }
    }
}

fn kind_tag(kind: ProfileKind) -> u8 {
    match kind {
        ProfileKind::ProviderChoice => 1,
        ProfileKind::SharedHostLogin => 2,
        ProfileKind::NamedProfile => 3,
        ProfileKind::AccountHome => 4,
        ProfileKind::Custom => 5,
    }
}

/// Computes the canonical SHA-256 ownership digest for a host-local profile identity.
pub(super) fn derive_owner_digest(
    host: &domain::ExecutionHost,
    provider: &domain::ProviderId,
    kind: ProfileKind,
    host_identity: &str,
) -> ProfileOwnerDigest {
    let mut hasher = Sha256::new();
    hasher.update(DOMAIN_TAG);
    hash_host(&mut hasher, host);
    hasher.update([kind_tag(kind)]);
    push_len_prefixed(&mut hasher, provider.as_str().as_bytes());
    push_len_prefixed(&mut hasher, host_identity.as_bytes());
    ProfileOwnerDigest(hasher.finalize().into())
}

/// Projects the first non-zero big-endian `u32` chunk from `digest` into a `ProfileId`.
/// Callers must pair this 32-bit wire handle with [`ProfileOwnerDigest`] to detect
/// collisions across restarts.
pub(super) fn profile_id_from_digest(digest: ProfileOwnerDigest) -> ProfileId {
    for bytes in digest.0.as_chunks::<4>().0 {
        if let Some(id) = NonZeroU32::new(u32::from_be_bytes(*bytes)) {
            return ProfileId(id);
        }
    }
    ProfileId(NonZeroU32::MIN)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hex(bytes: &[u8]) -> String {
        use std::fmt::Write;
        let mut out = String::with_capacity(bytes.len() * 2);
        for byte in bytes {
            let _written = write!(&mut out, "{byte:02x}");
        }
        out
    }

    #[test]
    fn sha2_crate_matches_standard_vector_and_redacts_debug() {
        let digest = ProfileOwnerDigest::from_bytes(Sha256::digest(b"abc").into());
        assert_eq!(
            hex(digest.as_bytes()),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(format!("{digest:?}"), "ProfileOwnerDigest(<redacted>)");
    }

    #[test]
    fn derive_owner_digest_and_profile_id_separate_host_provider_kind_and_identity()
    -> Result<(), domain::InvalidId> {
        let win = domain::ExecutionHost::Windows;
        let ubuntu = domain::ExecutionHost::Wsl(domain::DistroId::new("Ubuntu")?);
        let debian = domain::ExecutionHost::Wsl(domain::DistroId::new("Debian")?);
        let claude = domain::ProviderId::new("claude")?;
        let codex = domain::ProviderId::new("codex")?;

        let a_digest = derive_owner_digest(&win, &claude, ProfileKind::NamedProfile, "home-a");
        let a_again = derive_owner_digest(&win, &claude, ProfileKind::NamedProfile, "home-a");
        let b_digest = derive_owner_digest(&win, &claude, ProfileKind::NamedProfile, "home-b");
        let ubuntu_digest =
            derive_owner_digest(&ubuntu, &claude, ProfileKind::NamedProfile, "home-a");
        let debian_digest =
            derive_owner_digest(&debian, &claude, ProfileKind::NamedProfile, "home-a");
        let codex_digest = derive_owner_digest(&win, &codex, ProfileKind::AccountHome, "home-a");
        let kind_digest = derive_owner_digest(&win, &claude, ProfileKind::Custom, "home-a");

        assert_eq!(a_digest, a_again);
        assert_eq!(
            profile_id_from_digest(a_digest),
            profile_id_from_digest(a_again)
        );
        for other in [
            b_digest,
            ubuntu_digest,
            debian_digest,
            codex_digest,
            kind_digest,
        ] {
            assert_ne!(a_digest, other);
            assert_ne!(
                profile_id_from_digest(a_digest),
                profile_id_from_digest(other)
            );
        }
        assert_ne!(ubuntu_digest, debian_digest);
        Ok(())
    }
}
