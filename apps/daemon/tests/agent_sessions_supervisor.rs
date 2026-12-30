//! Behavioral verification suite for daemon session supervision.
//! All tests use injected synthetic catalog, driver, journal, and clock ports.

#[path = "agent_sessions_supervisor/harness.rs"]
mod harness;

#[path = "agent_sessions_supervisor/disconnect_reconnect.rs"]
mod disconnect_reconnect;

#[path = "agent_sessions_supervisor/validation_and_writer_pinning.rs"]
mod validation_and_writer_pinning;

#[path = "agent_sessions_supervisor/requests_and_decisions.rs"]
mod requests_and_decisions;

#[path = "agent_sessions_supervisor/queue_steer_cancel_isolation.rs"]
mod queue_steer_cancel_isolation;

#[path = "agent_sessions_supervisor/recovery_and_reconciliation.rs"]
mod recovery_and_reconciliation;

#[path = "agent_sessions_supervisor/concurrency_and_recovery.rs"]
mod concurrency_and_recovery;
