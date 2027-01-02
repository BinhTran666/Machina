//! Execution host and authenticated local session transport.
mod acp_driver;
mod host;
pub use host::serve;
pub mod agent_catalog;
pub mod agent_sessions;
pub mod session_driver;
pub mod session_journal;
pub mod transport;
