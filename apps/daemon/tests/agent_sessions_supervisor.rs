//! Behavioral verification suite for Issue #24 daemon session supervision.
//! All tests use injected synthetic catalog, driver, journal, and clock ports.

#[path = "agent_sessions_supervisor/harness.rs"]
mod harness;

#[path = "agent_sessions_supervisor/ac1_disconnect_reconnect.rs"]
mod ac1_disconnect_reconnect;

#[path = "agent_sessions_supervisor/ac2_validation_writer_pinning.rs"]
mod ac2_validation_writer_pinning;

#[path = "agent_sessions_supervisor/ac3_requests_and_decisions.rs"]
mod ac3_requests_and_decisions;

#[path = "agent_sessions_supervisor/ac4_queue_steer_cancel_isolation.rs"]
mod ac4_queue_steer_cancel_isolation;

#[path = "agent_sessions_supervisor/ac5_recovery_and_reconciliation.rs"]
mod ac5_recovery_and_reconciliation;
