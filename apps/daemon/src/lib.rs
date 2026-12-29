//! Execution-host seams. Each team can implement its module against the
//! shared contracts without wiring a production host in main.
pub mod agent_catalog;
pub mod agent_sessions;
pub mod session_driver;
pub mod session_journal;
pub mod transport;
