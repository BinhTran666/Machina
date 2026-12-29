use serde::{Deserialize, Serialize};
use ts_rs::TS;

mod catalog;
mod command;
mod event;
mod identity;

pub use catalog::*;
pub use command::*;
pub use event::*;
pub use identity::*;

pub const PROTOCOL_VERSION: u16 = 1;

/// Session commands are version-checked during decoding, before dispatch.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(try_from = "u16", into = "u16")]
#[ts(type = "1")]
pub struct ProtocolVersion;

impl TryFrom<u16> for ProtocolVersion {
    type Error = &'static str;

    fn try_from(value: u16) -> Result<Self, Self::Error> {
        (value == PROTOCOL_VERSION)
            .then_some(Self)
            .ok_or("incompatible session protocol")
    }
}

impl From<ProtocolVersion> for u16 {
    fn from(_: ProtocolVersion) -> Self {
        PROTOCOL_VERSION
    }
}

#[derive(Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ShellInfo {
    pub protocol_version: u16,
    pub os: String,
    pub arch: String,
}

impl ShellInfo {
    pub fn current() -> Self {
        Self {
            protocol_version: PROTOCOL_VERSION,
            os: std::env::consts::OS.into(),
            arch: std::env::consts::ARCH.into(),
        }
    }
}
