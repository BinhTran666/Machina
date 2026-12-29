use crate::{
    AttemptId, ExecutionHost, ModelId, ProfileId, ProtocolVersion, ProviderId, WorktreeId,
};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// A missing flag is false. Additional, unrecognized claims confer no authority.
#[derive(Clone, Copy, Default, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(default, rename_all = "camelCase")]
pub struct Capabilities {
    pub resume: bool,
    pub queue: bool,
    pub steer: bool,
    pub permissions: bool,
    pub input: bool,
    pub attachments: bool,
    pub mcp: bool,
    pub model_selection: bool,
    pub effort: bool,
    pub plans: bool,
    pub context: bool,
    pub child_work: bool,
}

impl Capabilities {
    pub fn intersect(self, other: Self) -> Self {
        Self {
            resume: self.resume && other.resume,
            queue: self.queue && other.queue,
            steer: self.steer && other.steer,
            permissions: self.permissions && other.permissions,
            input: self.input && other.input,
            attachments: self.attachments && other.attachments,
            mcp: self.mcp && other.mcp,
            model_selection: self.model_selection && other.model_selection,
            effort: self.effort && other.effort,
            plans: self.plans && other.plans,
            context: self.context && other.context,
            child_work: self.child_work && other.child_work,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CatalogQuery {
    pub protocol_version: ProtocolVersion,
    pub host: ExecutionHost,
    pub worktree_id: WorktreeId,
    pub attempt_id: AttemptId,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum AccountState {
    SignedIn,
    SignedOut,
    Pending,
    Unsupported,
    Unknown,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum Availability {
    Ready,
    Missing,
    Incompatible,
    Unsupported,
    Unavailable,
    Unverified,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum AdapterSource {
    BuiltIn,
    External,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ModelOption {
    pub model_id: ModelId,
    pub efforts: Vec<String>,
}

/// One provider/profile pair per row. Use a host-assigned handle even for
/// the default profile. Labels are user-selected aliases, never login data.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CatalogEntry {
    pub provider_id: ProviderId,
    pub profile_id: ProfileId,
    pub profile_label: String,
    pub installation: Availability,
    pub cli_version: Option<String>,
    pub account: AccountState,
    pub source: AdapterSource,
    pub adapter: Availability,
    pub adapter_version: Option<String>,
    pub adapter_account: AccountState,
    pub capabilities: Capabilities,
    pub models: Vec<ModelOption>,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct CatalogReply {
    pub query: CatalogQuery,
    pub entries: Vec<CatalogEntry>,
}
