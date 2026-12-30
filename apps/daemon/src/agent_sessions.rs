//! Scope and capability checks shared by the real and synthetic hosts, plus the
//! execution-host session supervisor that enforces writer ownership,
//! persist-before-dispatch, single-use decisions, queueing, cancellation, and
//! safe recovery without automatic replay.
//!
//! # State transition table
//!
//! This table mirrors [`STATE_TRANSITION_TABLE`] and documents every enforced
//! transition in [`AgentSessionService`].
//!
//! | ID | From | Trigger | Guard | To | Side effects |
//! | --- | --- | --- | --- | --- | --- |
//! | T01 | Absent/Closed/Disconnected | Start | Host, worktree, catalog, model, capability valid | Starting | Claim writer, append Intent(Start), dispatch Start |
//! | T02 | Starting/Resuming/Ready | Start/Resume (competing) | Live writer already holds conversation | Unchanged | Refuse with Conflict; 0 journal writes, 0 driver calls |
//! | T03 | Starting/Resuming | Event(Ready) | Exact current scope and sequence | Ready | Intersect effective caps with peer caps; keep pinned profile |
//! | T04 | Ready (Idle) | Submit(Send) | Valid scope, caps, unseen or NotSent turn | PersistingIntent -> Dispatching -> AwaitingAck | Append Intent(Send), mark Unconfirmed, dispatch Send |
//! | T05 | Ready (Idle) | Submit(Send) | Pre-dispatch journal append fails | Ready (Idle) | Record NotSent; retry unlocked; 0 driver calls |
//! | T06 | Ready (non-Idle) | Submit(Send) | Turn not Idle or submission already known | Unchanged | Refuse with Conflict; 0 journal writes, 0 driver calls |
//! | T07 | AwaitingAck | Event(Delivery(Ack)/progress) | Exact current scope and turn | Running | Mark submission Acknowledged; apply turn update |
//! | T08 | Dispatching | Driver dispatch Err | Write may have crossed process boundary | Ready (Idle) | Keep Unconfirmed; pause queue; append Delivery(Unconfirmed) |
//! | T09 | AwaitingAck | Host/driver loss | No ack received before disconnect | Disconnected | Keep Unconfirmed; expire pending; release lease |
//! | T10 | Disconnected/Absent | recover_session | Writer claim succeeds; journal readable | Recovered | Restore history/draft/unconfirmed; pending=None; 0 driver calls |
//! | T11 | Recovered/Ready | Submit(Send) on Unconfirmed | Non-delivery not yet established | Unchanged | Refuse with Conflict; 0 journal writes, 0 driver calls |
//! | T12 | Recovered/Ready | reconcile(Inconclusive/ConfirmedDelivered) | Submission is Unconfirmed | Unchanged/Acknowledged | Keep retry locked; append Delivery event |
//! | T13 | Recovered/Ready | reconcile(ConfirmedNotDelivered) | Submission is Unconfirmed | Recovered/Ready (NotSent) | Append Delivery(NotSent); unlock retry |
//! | T14 | AwaitingAck/Running | Event(Permission/InputRequested) | No existing pending request | Running (Pending) | Mark acked; install single-use pending request |
//! | T15 | Running (Pending) | Permission/Input | Exact scope, turn, requestId, kind, cap | Running (no pending) | Consume once, append Intent, dispatch reply |
//! | T16 | Any | Duplicate/stale/wrong-host decision | Scope, turn, requestId, kind, or cap mismatch | Unchanged | Refuse with Stale/Unsupported; 0 journal, 0 driver |
//! | T17 | Ready | Submit(Queue) | cap.queue true, queue under cap | Queued or promoted | Append Intent(Queue) + Delivery(Queued); promote if Idle+Active |
//! | T18 | Ready (Running) | Submit(Steer) | cap.steer true, matching turnId, new submissionId | Running | Record submission, append Intent(Steer), dispatch Steer |
//! | T19 | Ready (AwaitingAck/Running) | Stop | Active turn matches | Cancelling(deadline) | Invalidate pending into unsettled, append Intent(Stop), dispatch |
//! | T20 | Cancelling | Event(Completed(Cancelled)) | Exact current scope and turn | Ready (Idle, Paused) | Settle unsettled as dismissed/resolved; pause queue |
//! | T21 | Cancelling | check_timeouts | clock.now() >= deadline | Disconnected (Paused) | Settle unsettled, append Failed(Timeout), release lease |
//! | T22 | Ready (Running) | Event(Completed(EndTurn)) | Queue Active and non-empty | Ready (Idle -> next turn) | Settle pending if open; promote next queued item |
//! | T23 | Ready (Active) | Event(Failed / non-EndTurn) | Exact current scope and turn | Ready (Idle, Paused) | Settle pending if open; pause queue |
//! | T24 | Ready (Idle, Paused) | resume_queue | Exact current scope, Idle turn | Ready (Idle or next turn) | Set queue Active; promote head if present |
//! | T25 | Ready (Attached) | SelectModel | cap.model_selection, catalog member, valid effort | Ready | Append Intent(SelectModel), dispatch, update model |
//! | T26 | Ready/Recovered | SaveDraft | Exact current scope | Unchanged lifecycle | Append Intent(SaveDraft), update draft; 0 driver calls |
//! | T27 | Any | discover | Host/worktree match, reply.query == query | Unchanged active sessions | Update cache for future sessions; keep active profile pinned |
//! | T28 | Starting/Resuming/Ready | disconnect_desktop | Host alive | Same lifecycle (Detached) | Move pending to unsettled; keep turn and writer lease |
//! | T29 | Starting/Resuming/Ready | reattach_desktop(new_scope) | Fresh attemptId on same conversation | Same lifecycle (Attached) | Rotate lease, expire pending/unsettled into expired_requests, keep retained driver/turn origin; 0 driver |
//! | T30 | Starting/Resuming/Ready | disconnect_host / disconnect_session | Execution host lost | Disconnected (Paused) | Expire pending, unacked->Unconfirmed, acked->Interrupted, release |
//! | T31 | Any | Late/foreign driver event | origin mismatches retained driver/turn/stop scope or request expired | Unchanged | Drop without journaling or mutating state |
//! | T32 | Any | next(after) duplicate/gap/overflow | after != delivered_cursor or evicted | Unchanged | Return Stale (dup) or Interrupted (gap/overflow) |

mod clock;
mod notify;
mod recovery;
mod state;
mod supervisor;
mod transitions;

pub use clock::{Clock, SystemClock};
pub use recovery::{
    ReconciliationEvidence, RecoveredConversation, RecoveredSteering, RecoveredTurn,
    RecoveredTurnOutcome, recover_conversation,
};
pub use state::{
    ClientAttachment, QueueStatus, SessionLifecycle, SessionSnapshot, SubmissionState, TurnPhase,
};
pub use supervisor::{
    AgentSessionService, DesktopDisconnectReport, DesktopReattachReport, HostDisconnectReport,
    RecoveredSession, SessionDisconnectReport, SupervisorConfig, TimeoutAction,
};
pub use transitions::{STATE_TRANSITION_TABLE, StateTransition};

use machina_ipc_protocol::{
    Capabilities, CommandFrame, ModelSelection, RequestId, SendMode, SessionCommand, SessionError,
    SessionScope, TurnRef,
};

pub enum Pending<'a> {
    Permission(&'a RequestId),
    Input(&'a RequestId),
}

/// Construct only from host state. Rebuild after a disconnect or decision.
/// Never use the command's own claims as the source of authority.
pub struct Admission<'a> {
    pub scope: &'a SessionScope,
    pub effective: Capabilities,
    pub active: Option<&'a TurnRef>,
    pub pending: Option<Pending<'a>>,
}

/// No public constructor. A driver never consumes an unchecked wire frame.
pub struct AdmittedCommand(CommandFrame);

impl AdmittedCommand {
    pub fn frame(&self) -> &CommandFrame {
        &self.0
    }
}

impl Admission<'_> {
    pub fn admit(&self, frame: CommandFrame) -> Result<AdmittedCommand, SessionError> {
        if &frame.scope != self.scope {
            return Err(SessionError::Stale);
        }
        let cap = self.effective;
        let permits_model =
            |model: &ModelSelection| cap.model_selection && (model.effort.is_none() || cap.effort);
        let supported = match &frame.command {
            SessionCommand::Start { model, mcp_servers } => {
                (mcp_servers.is_empty() || cap.mcp) && model.as_ref().is_none_or(permits_model)
            }
            SessionCommand::Resume { .. } => cap.resume,
            SessionCommand::SelectModel { model } => permits_model(model),
            SessionCommand::Submit {
                mode,
                turn,
                text,
                attachments,
            } => {
                if text.trim().is_empty() && attachments.is_empty() {
                    return Err(SessionError::Invalid);
                }
                let mode_supported = match mode {
                    SendMode::Send => true,
                    SendMode::Queue => cap.queue,
                    SendMode::Steer => {
                        // Steering has a new submission ID within the running turn.
                        if !self.active.is_some_and(|active| {
                            active.turn_id == turn.turn_id
                                && active.submission_id != turn.submission_id
                        }) {
                            return Err(SessionError::Stale);
                        }
                        cap.steer
                    }
                };
                mode_supported && (attachments.is_empty() || cap.attachments)
            }
            SessionCommand::Stop { turn } => {
                self.check_turn(turn)?;
                true
            }
            SessionCommand::Permission {
                turn, request_id, ..
            } => {
                self.check_turn(turn)?;
                if !matches!(self.pending, Some(Pending::Permission(id)) if id == request_id) {
                    return Err(SessionError::Stale);
                }
                cap.permissions
            }
            SessionCommand::Input {
                turn, request_id, ..
            } => {
                self.check_turn(turn)?;
                if !matches!(self.pending, Some(Pending::Input(id)) if id == request_id) {
                    return Err(SessionError::Stale);
                }
                cap.input
            }
            SessionCommand::SaveDraft { .. } => true,
        };
        if !supported {
            return Err(SessionError::Unsupported);
        }
        Ok(AdmittedCommand(frame))
    }

    fn check_turn(&self, turn: &TurnRef) -> Result<(), SessionError> {
        if self.active == Some(turn) {
            Ok(())
        } else {
            Err(SessionError::Stale)
        }
    }
}
