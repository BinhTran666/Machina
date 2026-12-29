//! Identity is structural. Never combine provider-assigned IDs by joining strings.

use std::num::NonZeroU32;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct InvalidId;

macro_rules! identifiers {
    ($($id:ident),+ $(,)?) => {$(
        #[derive(Debug, Clone, PartialEq, Eq, Hash)]
        pub struct $id(String);

        impl $id {
            pub fn new(value: impl Into<String>) -> Result<Self, InvalidId> {
                let value = value.into();
                if value.is_empty() || value.len() > 256 || value.trim() != value
                    || value.chars().any(char::is_control) {
                    return Err(InvalidId);
                }
                Ok(Self(value))
            }

            pub fn as_str(&self) -> &str { &self.0 }
        }
    )+};
}

identifiers!(
    DistroId,
    WorktreeId,
    ProviderId,
    SessionId,
    AttemptId,
    TurnId,
    SubmissionId,
    RequestId,
    ToolCallId,
    ModelId,
    AttachmentId,
    ServerId,
);

/// Opaque, host-local handle. Never an email, credential or account directory.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct ProfileId(pub NonZeroU32);

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum ExecutionHost {
    Windows,
    MacOS,
    Linux,
    Wsl(DistroId),
}

/// Stable across reconnects, suitable for draft and journal ownership.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct Conversation {
    pub host: ExecutionHost,
    pub worktree: WorktreeId,
    pub provider: ProviderId,
    pub profile: ProfileId,
    pub session: SessionId,
}

/// An old connection never acquires authority over a reattached conversation.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct SessionScope {
    pub conversation: Conversation,
    pub attempt: AttemptId,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct Turn {
    pub turn: TurnId,
    pub submission: SubmissionId,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct EventOrder(pub NonZeroU32);

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn identical_local_ids_are_distinct_across_hosts_and_attempts() -> Result<(), InvalidId> {
        let windows = SessionScope {
            conversation: Conversation {
                host: ExecutionHost::Windows,
                worktree: WorktreeId::new("Oak/a")?,
                provider: ProviderId::new("fifth")?,
                profile: ProfileId(NonZeroU32::MIN),
                session: SessionId::new("main")?,
            },
            attempt: AttemptId::new("a1")?,
        };
        let mut ubuntu = windows.clone();
        ubuntu.conversation.host = ExecutionHost::Wsl(DistroId::new("Ubuntu")?);
        let reconnected = SessionScope {
            attempt: AttemptId::new("a2")?,
            ..ubuntu.clone()
        };
        assert_ne!(windows.conversation, ubuntu.conversation);
        assert_eq!(ubuntu.conversation, reconnected.conversation);
        assert_ne!(ubuntu, reconnected);
        Ok(())
    }

    #[test]
    fn ids_are_bounded_and_preserve_spelling() -> Result<(), InvalidId> {
        for bad in ["", " ", " x", "x\n", "x\0y", &"x".repeat(257)] {
            assert_eq!(RequestId::new(bad), Err(InvalidId));
        }
        assert_ne!(WorktreeId::new("Oak/a")?, WorktreeId::new("oak/a")?);
        assert_eq!(SessionId::new("a:b/c")?.as_str(), "a:b/c");
        Ok(())
    }
}
