//! Scope and capability checks shared by the real and synthetic hosts.
//! The supervisor still owns writer admission, request consumption, model
//! availability and durable intent before any side effect.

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
