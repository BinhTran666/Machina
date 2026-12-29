//! Wire wrappers delegate validation to the framework-free domain.
use machina_domain::session as domain;
use serde::{Deserialize, Serialize};
use std::num::NonZeroU32;
use ts_rs::TS;

macro_rules! wire_ids {
    ($($id:ident => $brand:literal),+ $(,)?) => {$(
        #[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
        #[serde(try_from = "String", into = "String")]
        #[ts(type = $brand)]
        pub struct $id(pub domain::$id);

        impl TryFrom<String> for $id {
            type Error = &'static str;
            fn try_from(value: String) -> Result<Self, Self::Error> {
                domain::$id::new(value).map(Self).map_err(|_| "invalid identifier")
            }
        }

        impl From<$id> for String {
            fn from(value: $id) -> Self { value.0.as_str().to_owned() }
        }
    )+}
}

wire_ids! {
    DistroId => "string & { readonly __id: 'DistroId' }",
    WorktreeId => "string & { readonly __id: 'WorktreeId' }",
    ProviderId => "string & { readonly __id: 'ProviderId' }",
    SessionId => "string & { readonly __id: 'SessionId' }",
    AttemptId => "string & { readonly __id: 'AttemptId' }",
    TurnId => "string & { readonly __id: 'TurnId' }",
    SubmissionId => "string & { readonly __id: 'SubmissionId' }",
    RequestId => "string & { readonly __id: 'RequestId' }",
    ToolCallId => "string & { readonly __id: 'ToolCallId' }",
    ModelId => "string & { readonly __id: 'ModelId' }",
    AttachmentId => "string & { readonly __id: 'AttachmentId' }",
    ServerId => "string & { readonly __id: 'ServerId' }",
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(type = "number & { readonly __id: 'ProfileId' }")]
pub struct ProfileId(pub NonZeroU32);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(type = "number & { readonly __id: 'EventOrder' }")]
pub struct EventOrder(pub NonZeroU32);

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
pub enum ExecutionHost {
    Windows {},
    MacOS {},
    Linux {},
    Wsl { distro: DistroId },
}

impl From<&ExecutionHost> for domain::ExecutionHost {
    fn from(host: &ExecutionHost) -> Self {
        match host {
            ExecutionHost::Windows {} => Self::Windows,
            ExecutionHost::MacOS {} => Self::MacOS,
            ExecutionHost::Linux {} => Self::Linux,
            ExecutionHost::Wsl { distro } => Self::Wsl(distro.0.clone()),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionScope {
    pub host: ExecutionHost,
    pub worktree_id: WorktreeId,
    pub provider_id: ProviderId,
    pub profile_id: ProfileId,
    pub session_id: SessionId,
    pub attempt_id: AttemptId,
}

impl From<&SessionScope> for domain::SessionScope {
    fn from(scope: &SessionScope) -> Self {
        Self {
            conversation: domain::Conversation {
                host: (&scope.host).into(),
                worktree: scope.worktree_id.0.clone(),
                provider: scope.provider_id.0.clone(),
                profile: domain::ProfileId(scope.profile_id.0),
                session: scope.session_id.0.clone(),
            },
            attempt: scope.attempt_id.0.clone(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TurnRef {
    pub turn_id: TurnId,
    pub submission_id: SubmissionId,
}

impl From<&TurnRef> for domain::Turn {
    fn from(value: &TurnRef) -> Self {
        Self {
            turn: value.turn_id.0.clone(),
            submission: value.submission_id.0.clone(),
        }
    }
}
