//! Implement the ACP bridge here. The runtime crate stays independent of daemon IPC.
use crate::agent_sessions::AdmittedCommand;
use machina_ipc_protocol::{RequestId, SessionError, SessionEvent, SessionScope};

/// The host sequences driver events only after checking the originating scope.
pub trait SessionDriver: Send + Sync {
    fn dispatch(
        &self,
        command: AdmittedCommand,
    ) -> impl Future<Output = Result<(), SessionError>> + Send;
    fn next_event(
        &self,
    ) -> impl Future<Output = Result<(SessionScope, SessionEvent), SessionError>> + Send;
    fn cancel_expired_request(
        &self,
        _scope: &SessionScope,
        _request_id: &RequestId,
    ) -> impl Future<Output = ()> + Send {
        async {}
    }
}
