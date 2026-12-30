//! Pure crash-recovery projection over durable journal records.
//! Recovered state never restores an actionable approval or input prompt.

use crate::session_journal::JournalRecord;
use machina_domain::session::{Conversation, SessionScope as Owner};
use machina_ipc_protocol::{
    AttachmentId, AttemptId, Capabilities, Delivery, EventFrame, ModelSelection, RequestId,
    SendMode, SessionCommand, SessionError, SessionEvent, StopReason, SubmissionId, TurnRef,
    TurnUpdate,
};
use std::collections::{HashMap, HashSet};

/// Affirmative or inconclusive evidence gathered outside the supervisor before
/// changing an `Unconfirmed` submission's retry eligibility.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReconciliationEvidence {
    ConfirmedDelivered,
    ConfirmedNotDelivered,
    Inconclusive,
}

/// Recovered outcome of one turn reconstructed strictly from durable records.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RecoveredTurnOutcome {
    Queued,
    NotSent,
    Unconfirmed,
    InterruptedAfterAck,
    Completed(StopReason),
    Failed(SessionError),
}

/// Recovered steering submission attached to an existing turn.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecoveredSteering {
    pub submission_id: SubmissionId,
    pub delivery: Delivery,
}

/// Recovered summary of a single turn. Contains no actionable pending prompt.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecoveredTurn {
    pub turn: TurnRef,
    pub attempt_id: AttemptId,
    pub prompt: String,
    pub attachments: Vec<AttachmentId>,
    pub delivery: Delivery,
    pub outcome: RecoveredTurnOutcome,
    pub steered: Vec<RecoveredSteering>,
    pub resolved_requests: Vec<RequestId>,
    pub expired_requests: Vec<RequestId>,
}

/// Complete recovered view of one conversation. By construction, there is no
/// field representing an active/actionable approval or input request.
#[derive(Clone, PartialEq, Eq)]
pub struct RecoveredConversation {
    pub conversation: Conversation,
    pub last_attempt: Option<AttemptId>,
    pub last_sequence: u32,
    pub has_ready_capabilities: bool,
    pub capabilities: Capabilities,
    pub model: Option<ModelSelection>,
    pub draft: String,
    pub history: Vec<EventFrame>,
    pub turns: Vec<RecoveredTurn>,
    pub queued_follow_ups: Vec<TurnRef>,
    pub resolved_requests: Vec<RequestId>,
    pub expired_requests: Vec<RequestId>,
}

impl RecoveredConversation {
    /// Returns every turn whose delivery remains uncertain after replay.
    #[must_use]
    pub fn unconfirmed_turns(&self) -> Vec<&TurnRef> {
        self.turns
            .iter()
            .filter(|turn| turn.outcome == RecoveredTurnOutcome::Unconfirmed)
            .map(|turn| &turn.turn)
            .collect()
    }

    /// Retry is permitted only when a turn is unknown or affirmatively `NotSent`.
    #[must_use]
    pub fn can_retry(&self, turn: &TurnRef) -> bool {
        let Some(found) = self.turns.iter().find(|entry| entry.turn == *turn) else {
            return true;
        };
        found.outcome == RecoveredTurnOutcome::NotSent
    }
}

struct ReplayContext {
    conversation: Conversation,
    last_attempt: Option<AttemptId>,
    last_sequence: u32,
    has_ready_capabilities: bool,
    capabilities: Capabilities,
    model: Option<ModelSelection>,
    draft: String,
    history: Vec<EventFrame>,
    turns: Vec<RecoveredTurn>,
    turn_index_by_id: HashMap<String, usize>,
    open_requests: HashMap<String, Vec<RequestId>>,
    resolved_requests: Vec<RequestId>,
    expired_requests: Vec<RequestId>,
    seen_events: HashSet<(String, u32)>,
}

impl ReplayContext {
    fn new(conversation: Conversation) -> Self {
        Self {
            conversation,
            last_attempt: None,
            last_sequence: 0,
            has_ready_capabilities: false,
            capabilities: Capabilities::default(),
            model: None,
            draft: String::new(),
            history: Vec::new(),
            turns: Vec::new(),
            turn_index_by_id: HashMap::new(),
            open_requests: HashMap::new(),
            resolved_requests: Vec::new(),
            expired_requests: Vec::new(),
            seen_events: HashSet::new(),
        }
    }

    fn record_attempt(&mut self, attempt: &AttemptId, sequence: Option<u32>) {
        if self.last_attempt.as_ref() != Some(attempt) {
            self.last_attempt = Some(attempt.clone());
            self.last_sequence = sequence.unwrap_or(0);
        } else if let Some(seq) = sequence {
            self.last_sequence = self.last_sequence.max(seq);
        }
    }

    fn ensure_turn(&mut self, turn: &TurnRef, attempt: &AttemptId) -> usize {
        let key = turn.turn_id.0.as_str().to_owned();
        if let Some(&idx) = self.turn_index_by_id.get(&key) {
            return idx;
        }
        let idx = self.turns.len();
        self.turns.push(RecoveredTurn {
            turn: turn.clone(),
            attempt_id: attempt.clone(),
            prompt: String::new(),
            attachments: Vec::new(),
            delivery: Delivery::Unconfirmed,
            outcome: RecoveredTurnOutcome::Unconfirmed,
            steered: Vec::new(),
            resolved_requests: Vec::new(),
            expired_requests: Vec::new(),
        });
        self.turn_index_by_id.insert(key, idx);
        idx
    }

    fn apply_intent(&mut self, frame: &machina_ipc_protocol::CommandFrame) {
        self.record_attempt(&frame.scope.attempt_id, None);
        match &frame.command {
            SessionCommand::Start { model, .. } => {
                if let Some(selected) = model {
                    self.model = Some(selected.clone());
                }
            }
            SessionCommand::SelectModel { model } => {
                self.model = Some(model.clone());
            }
            SessionCommand::SaveDraft { text } => {
                self.draft.clone_from(text);
            }
            SessionCommand::Submit {
                turn,
                mode,
                text,
                attachments,
            } => self.apply_submit_intent(&frame.scope.attempt_id, turn, *mode, text, attachments),
            SessionCommand::Resume { .. }
            | SessionCommand::Stop { .. }
            | SessionCommand::Permission { .. }
            | SessionCommand::Input { .. } => {}
        }
    }

    fn apply_submit_intent(
        &mut self,
        attempt: &AttemptId,
        turn: &TurnRef,
        mode: SendMode,
        text: &str,
        attachments: &[AttachmentId],
    ) {
        match mode {
            SendMode::Send => {
                let key = turn.turn_id.0.as_str();
                if let Some(&idx) = self.turn_index_by_id.get(key) {
                    let entry = &mut self.turns[idx];
                    let is_valid_promotion = entry.outcome == RecoveredTurnOutcome::Queued
                        && entry.turn == *turn
                        && entry.prompt == text
                        && entry.attachments == attachments;
                    let is_retry_after_not_sent = entry.outcome == RecoveredTurnOutcome::NotSent
                        && entry.turn == *turn
                        && entry.prompt == text
                        && entry.attachments == attachments;
                    if is_valid_promotion || is_retry_after_not_sent {
                        entry.attempt_id = attempt.clone();
                        text.clone_into(&mut entry.prompt);
                        entry.attachments = attachments.to_vec();
                        entry.delivery = Delivery::Unconfirmed;
                        entry.outcome = RecoveredTurnOutcome::Unconfirmed;
                    }
                    return;
                }
                let idx = self.ensure_turn(turn, attempt);
                let entry = &mut self.turns[idx];
                entry.turn = turn.clone();
                entry.attempt_id = attempt.clone();
                text.clone_into(&mut entry.prompt);
                entry.attachments = attachments.to_vec();
                entry.delivery = Delivery::Unconfirmed;
                entry.outcome = RecoveredTurnOutcome::Unconfirmed;
            }
            SendMode::Queue => {
                if self.turn_index_by_id.contains_key(turn.turn_id.0.as_str()) {
                    return;
                }
                let idx = self.ensure_turn(turn, attempt);
                let entry = &mut self.turns[idx];
                entry.turn = turn.clone();
                entry.attempt_id = attempt.clone();
                text.clone_into(&mut entry.prompt);
                entry.attachments = attachments.to_vec();
                entry.delivery = Delivery::Queued;
                entry.outcome = RecoveredTurnOutcome::Queued;
            }
            SendMode::Steer => {
                let idx = self.ensure_turn(turn, attempt);
                let entry = &mut self.turns[idx];
                if !entry
                    .steered
                    .iter()
                    .any(|item| item.submission_id == turn.submission_id)
                {
                    entry.steered.push(RecoveredSteering {
                        submission_id: turn.submission_id.clone(),
                        delivery: Delivery::Unconfirmed,
                    });
                }
            }
        }
    }

    fn apply_event(&mut self, frame: &EventFrame) {
        let dedup_key = (
            frame.scope.attempt_id.0.as_str().to_owned(),
            frame.sequence.0.get(),
        );
        if !self.seen_events.insert(dedup_key) {
            return;
        }
        self.record_attempt(&frame.scope.attempt_id, Some(frame.sequence.0.get()));
        self.history.push(frame.clone());
        match &frame.event {
            SessionEvent::Ready {
                capabilities,
                model,
            } => {
                self.has_ready_capabilities = true;
                self.capabilities = *capabilities;
                if let Some(selected) = model {
                    self.model = Some(selected.clone());
                }
            }
            SessionEvent::Turn { turn, update } => {
                self.apply_turn_update(&frame.scope.attempt_id, turn, update);
            }
            SessionEvent::Error { .. } => {}
        }
    }

    fn mark_acknowledged(entry: &mut RecoveredTurn, turn: &TurnRef) {
        if let Some(steered) = entry
            .steered
            .iter_mut()
            .find(|item| item.submission_id == turn.submission_id)
        {
            steered.delivery = Delivery::Acknowledged;
            return;
        }
        entry.delivery = Delivery::Acknowledged;
        if matches!(
            entry.outcome,
            RecoveredTurnOutcome::Queued
                | RecoveredTurnOutcome::NotSent
                | RecoveredTurnOutcome::Unconfirmed
        ) {
            entry.outcome = RecoveredTurnOutcome::InterruptedAfterAck;
        }
    }

    fn expire_turn_requests(&mut self, turn_id: &str, idx: usize) {
        if let Some(open) = self.open_requests.remove(turn_id) {
            for request_id in open {
                self.turns[idx].expired_requests.push(request_id.clone());
                self.expired_requests.push(request_id);
            }
        }
    }

    fn apply_turn_update(&mut self, attempt: &AttemptId, turn: &TurnRef, update: &TurnUpdate) {
        let idx = self.ensure_turn(turn, attempt);
        let turn_id = turn.turn_id.0.as_str().to_owned();
        match update {
            TurnUpdate::Delivery { state } => self.apply_delivery_update(idx, turn, *state),
            TurnUpdate::PermissionRequested { request_id, .. }
            | TurnUpdate::InputRequested { request_id, .. } => {
                Self::mark_acknowledged(&mut self.turns[idx], turn);
                let open = self.open_requests.entry(turn_id).or_default();
                if !open.iter().any(|existing| existing == request_id) {
                    open.push(request_id.clone());
                }
            }
            TurnUpdate::PermissionResolved { request_id, .. }
            | TurnUpdate::InputResolved { request_id } => {
                Self::mark_acknowledged(&mut self.turns[idx], turn);
                if let Some(open) = self.open_requests.get_mut(&turn_id) {
                    open.retain(|existing| existing != request_id);
                }
                if !self.resolved_requests.iter().any(|id| id == request_id) {
                    self.resolved_requests.push(request_id.clone());
                }
                if !self.turns[idx]
                    .resolved_requests
                    .iter()
                    .any(|id| id == request_id)
                {
                    self.turns[idx].resolved_requests.push(request_id.clone());
                }
            }
            TurnUpdate::Completed { reason } => {
                let entry = &mut self.turns[idx];
                if entry.delivery != Delivery::NotSent {
                    entry.delivery = Delivery::Acknowledged;
                }
                entry.outcome = RecoveredTurnOutcome::Completed(*reason);
                self.expire_turn_requests(&turn_id, idx);
            }
            TurnUpdate::Failed { error } => {
                let entry = &mut self.turns[idx];
                entry.outcome = RecoveredTurnOutcome::Failed(*error);
                self.expire_turn_requests(&turn_id, idx);
            }
            TurnUpdate::Text { .. }
            | TurnUpdate::Tool { .. }
            | TurnUpdate::Diff { .. }
            | TurnUpdate::Plan { .. }
            | TurnUpdate::Context { .. }
            | TurnUpdate::ChildWork { .. } => {
                Self::mark_acknowledged(&mut self.turns[idx], turn);
            }
        }
    }

    fn apply_delivery_update(&mut self, idx: usize, turn: &TurnRef, state: Delivery) {
        let entry = &mut self.turns[idx];
        if let Some(steered) = entry
            .steered
            .iter_mut()
            .find(|item| item.submission_id == turn.submission_id)
        {
            steered.delivery = state;
            return;
        }
        match state {
            Delivery::Queued => {
                if !matches!(
                    entry.outcome,
                    RecoveredTurnOutcome::Completed(_) | RecoveredTurnOutcome::Failed(_)
                ) {
                    entry.delivery = Delivery::Queued;
                    entry.outcome = RecoveredTurnOutcome::Queued;
                }
            }
            Delivery::Acknowledged => Self::mark_acknowledged(entry, turn),
            Delivery::NotSent => {
                entry.delivery = Delivery::NotSent;
                entry.outcome = RecoveredTurnOutcome::NotSent;
            }
            Delivery::Unconfirmed => {
                if matches!(
                    entry.outcome,
                    RecoveredTurnOutcome::Queued
                        | RecoveredTurnOutcome::NotSent
                        | RecoveredTurnOutcome::Unconfirmed
                ) {
                    entry.delivery = Delivery::Unconfirmed;
                    entry.outcome = RecoveredTurnOutcome::Unconfirmed;
                }
            }
        }
    }

    fn finish(mut self) -> RecoveredConversation {
        for (turn_id, open) in std::mem::take(&mut self.open_requests) {
            let idx = self.turn_index_by_id.get(&turn_id).copied();
            for request_id in open {
                if let Some(turn_idx) = idx {
                    self.turns[turn_idx]
                        .expired_requests
                        .push(request_id.clone());
                }
                self.expired_requests.push(request_id);
            }
        }
        let queued_follow_ups = self
            .turns
            .iter()
            .filter(|turn| turn.outcome == RecoveredTurnOutcome::Queued)
            .map(|turn| turn.turn.clone())
            .collect();
        RecoveredConversation {
            conversation: self.conversation,
            last_attempt: self.last_attempt,
            last_sequence: self.last_sequence,
            has_ready_capabilities: self.has_ready_capabilities,
            capabilities: self.capabilities,
            model: self.model,
            draft: self.draft,
            history: self.history,
            turns: self.turns,
            queued_follow_ups,
            resolved_requests: self.resolved_requests,
            expired_requests: self.expired_requests,
        }
    }
}

/// Reconstructs a conversation strictly from durable records belonging to it.
/// Any unanswered permission or input request is moved to `expired_requests`.
#[must_use]
pub fn recover_conversation(
    conversation: &Conversation,
    records: &[JournalRecord],
) -> RecoveredConversation {
    let mut ctx = ReplayContext::new(conversation.clone());
    for record in records {
        match record {
            JournalRecord::Intent(frame) => {
                if Owner::from(&frame.scope).conversation == *conversation {
                    ctx.apply_intent(frame);
                }
            }
            JournalRecord::Event(frame) => {
                if Owner::from(&frame.scope).conversation == *conversation {
                    ctx.apply_event(frame);
                }
            }
        }
    }
    ctx.finish()
}
