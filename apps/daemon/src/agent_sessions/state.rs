//! Per-conversation runtime state, capability/model validation, and read-only
//! snapshots exposed by the session supervisor.

use super::{Admission, Pending};
use machina_domain::session::SessionScope as Owner;
use machina_domain::session::SubmissionId as DomainSubmissionId;
use machina_ipc_protocol::{
    AccountState, AttachmentId, Availability, Capabilities, CatalogEntry, EventFrame,
    ModelSelection, RequestId, SessionError, SessionEvent, SessionScope, StopReason, TurnRef,
};
use std::{
    collections::{BTreeMap, HashMap, HashSet, VecDeque},
    time::Duration,
};

/// Lifecycle state of an execution-host session attempt.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SessionLifecycle {
    Starting,
    Resuming,
    Ready,
    Recovered,
    Disconnected,
    Closed,
}

/// Whether a desktop client is currently attached to the surviving daemon session.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClientAttachment {
    Attached,
    Detached,
}

/// Current execution phase of the active turn slot.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TurnPhase {
    Idle,
    PersistingIntent,
    Dispatching,
    AwaitingAck,
    Running,
    Cancelling,
}

/// Whether queued follow-ups automatically advance when the active turn ends.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QueueStatus {
    Active,
    Paused,
}

/// Durable delivery/completion state tracked for one `(turn_id, submission_id)`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SubmissionState {
    Queued,
    Unconfirmed,
    Acknowledged,
    NotSent,
    Completed(StopReason),
    Failed(SessionError),
}

/// Read-only projection of a conversation's supervised runtime state.
#[derive(Clone, PartialEq, Eq)]
pub struct SessionSnapshot {
    pub scope: SessionScope,
    pub lifecycle: SessionLifecycle,
    pub client_attachment: ClientAttachment,
    pub effective_capabilities: Capabilities,
    pub model: Option<ModelSelection>,
    pub draft: String,
    pub active_turn: Option<TurnRef>,
    pub turn_phase: TurnPhase,
    pub pending_request_id: Option<RequestId>,
    pub queue_len: usize,
    pub queue_status: QueueStatus,
    pub last_sequence: u32,
    pub delivered_cursor: u32,
    submissions: BTreeMap<(String, String), SubmissionState>,
}

impl SessionSnapshot {
    #[must_use]
    pub fn submission_state(&self, turn: &TurnRef) -> Option<SubmissionState> {
        self.submissions.get(&turn_key(turn)).copied()
    }

    /// Retry is allowed only if the submission was never dispatched or
    /// non-delivery was affirmatively established.
    #[must_use]
    pub fn can_retry(&self, turn: &TurnRef) -> bool {
        match self.submission_state(turn) {
            None | Some(SubmissionState::NotSent) => true,
            Some(
                SubmissionState::Queued
                | SubmissionState::Unconfirmed
                | SubmissionState::Acknowledged
                | SubmissionState::Completed(_)
                | SubmissionState::Failed(_),
            ) => false,
        }
    }
}

pub(super) fn turn_key(turn: &TurnRef) -> (String, String) {
    (
        turn.turn_id.0.as_str().to_owned(),
        turn.submission_id.0.as_str().to_owned(),
    )
}

pub(super) fn validate_catalog_entry(
    entry: &CatalogEntry,
    policy: Capabilities,
) -> Result<Capabilities, SessionError> {
    if entry.installation != Availability::Ready || entry.adapter != Availability::Ready {
        return Err(SessionError::Unavailable);
    }
    if matches!(
        entry.account,
        AccountState::SignedOut | AccountState::Pending
    ) || matches!(
        entry.adapter_account,
        AccountState::SignedOut | AccountState::Pending
    ) {
        return Err(SessionError::AuthenticationRequired);
    }
    let mut effective = policy.intersect(entry.capabilities);
    if entry.models.is_empty() {
        effective.model_selection = false;
        effective.effort = false;
    }
    Ok(effective)
}

pub(super) fn validate_model_selection(
    entry: &CatalogEntry,
    effective: Capabilities,
    selection: &ModelSelection,
) -> Result<(), SessionError> {
    if !effective.model_selection {
        return Err(SessionError::Unsupported);
    }
    if selection.effort.is_some() && !effective.effort {
        return Err(SessionError::Unsupported);
    }
    let Some(option) = entry
        .models
        .iter()
        .find(|item| item.model_id == selection.model_id)
    else {
        return Err(SessionError::Stale);
    };
    if let Some(effort) = &selection.effort
        && !option.efforts.iter().any(|candidate| candidate == effort)
    {
        return Err(SessionError::Stale);
    }
    Ok(())
}

#[derive(Clone)]
pub(super) enum PendingRequestKind {
    Permission,
    Input,
}

#[derive(Clone)]
pub(super) struct PendingRequest {
    pub(super) turn: TurnRef,
    pub(super) request_id: RequestId,
    pub(super) kind: PendingRequestKind,
}

#[derive(Clone)]
pub(super) struct TurnTracker {
    pub(super) dispatch_id: u64,
    pub(super) turn: TurnRef,
    pub(super) dispatch_scope: SessionScope,
    pub(super) seen_submissions: HashMap<DomainSubmissionId, SessionScope>,
    pub(super) seen_requests: HashSet<String>,
    pub(super) expired_requests: HashSet<String>,
    pub(super) pending: Option<PendingRequest>,
    pub(super) unsettled: Option<PendingRequest>,
}

impl TurnTracker {
    pub(super) fn new(turn: TurnRef, dispatch_scope: SessionScope, dispatch_id: u64) -> Self {
        let mut seen_submissions = HashMap::new();
        seen_submissions.insert(turn.submission_id.0.clone(), dispatch_scope.clone());
        Self {
            dispatch_id,
            turn,
            dispatch_scope,
            seen_submissions,
            seen_requests: HashSet::new(),
            expired_requests: HashSet::new(),
            pending: None,
            unsettled: None,
        }
    }

    pub(super) fn is_request_retired(&self, request_id: &RequestId) -> bool {
        let id = request_id.0.as_str();
        self.expired_requests.contains(id) || self.seen_requests.contains(id)
    }

    pub(super) fn expected_origin_for(&self, turn: &TurnRef) -> Option<&SessionScope> {
        if self.turn == *turn {
            Some(&self.dispatch_scope)
        } else if self.turn.turn_id == turn.turn_id {
            self.seen_submissions.get(&turn.submission_id.0)
        } else {
            None
        }
    }
}

#[derive(Clone)]
pub(super) struct CancellingTracker {
    pub(super) cancel_id: u64,
    pub(super) tracker: TurnTracker,
    pub(super) stop_scope: SessionScope,
    pub(super) deadline: Duration,
}

#[derive(Clone)]
pub(super) enum ActiveTurnSlot {
    Idle,
    PersistingIntent(TurnTracker),
    Dispatching(TurnTracker),
    AwaitingAck(TurnTracker),
    Running(TurnTracker),
    Cancelling(CancellingTracker),
}

impl ActiveTurnSlot {
    pub(super) fn phase(&self) -> TurnPhase {
        match self {
            Self::Idle => TurnPhase::Idle,
            Self::PersistingIntent(_) => TurnPhase::PersistingIntent,
            Self::Dispatching(_) => TurnPhase::Dispatching,
            Self::AwaitingAck(_) => TurnPhase::AwaitingAck,
            Self::Running(_) => TurnPhase::Running,
            Self::Cancelling(_) => TurnPhase::Cancelling,
        }
    }

    pub(super) fn tracker(&self) -> Option<&TurnTracker> {
        match self {
            Self::Idle => None,
            Self::PersistingIntent(tracker)
            | Self::Dispatching(tracker)
            | Self::AwaitingAck(tracker)
            | Self::Running(tracker) => Some(tracker),
            Self::Cancelling(cancelling) => Some(&cancelling.tracker),
        }
    }

    pub(super) fn tracker_mut(&mut self) -> Option<&mut TurnTracker> {
        match self {
            Self::Idle => None,
            Self::PersistingIntent(tracker)
            | Self::Dispatching(tracker)
            | Self::AwaitingAck(tracker)
            | Self::Running(tracker) => Some(tracker),
            Self::Cancelling(cancelling) => Some(&mut cancelling.tracker),
        }
    }

    pub(super) fn active_turn_ref(&self) -> Option<&TurnRef> {
        self.tracker().map(|tracker| &tracker.turn)
    }

    pub(super) fn pending(&self) -> Option<&PendingRequest> {
        self.tracker().and_then(|tracker| tracker.pending.as_ref())
    }
}

#[derive(Clone)]
pub(super) struct QueuedFollowUp {
    pub(super) turn: TurnRef,
    pub(super) text: String,
    pub(super) attachments: Vec<AttachmentId>,
}

pub(super) struct PendingDriverEvent {
    pub(super) origin: SessionScope,
    pub(super) event: SessionEvent,
}

pub(super) struct QueuedPromotion {
    pub(super) instance_id: u64,
    pub(super) dispatch_id: u64,
    pub(super) owner: Owner,
    pub(super) admitted: super::AdmittedCommand,
    pub(super) follow_up: QueuedFollowUp,
}

pub(super) struct EventStreamBuffer {
    pub(super) next_sequence: u32,
    pub(super) delivered_cursor: u32,
    pub(super) buffer: VecDeque<EventFrame>,
    pub(super) max_live_buffer: usize,
}

impl EventStreamBuffer {
    pub(super) fn new(max_live_buffer: usize) -> Self {
        Self {
            next_sequence: 0,
            delivered_cursor: 0,
            buffer: VecDeque::new(),
            max_live_buffer: max_live_buffer.max(1),
        }
    }

    pub(super) fn push(&mut self, frame: EventFrame) {
        self.next_sequence = frame.sequence.0.get();
        self.buffer.push_back(frame);
        while self.buffer.len() > self.max_live_buffer {
            self.buffer.pop_front();
        }
    }

    pub(super) fn find(&self, sequence: u32) -> Option<&EventFrame> {
        self.buffer
            .iter()
            .find(|frame| frame.sequence.0.get() == sequence)
    }

    pub(super) fn reset_for_new_attempt(&mut self) {
        self.next_sequence = 0;
        self.delivered_cursor = 0;
        self.buffer.clear();
    }
}

pub(super) struct ConversationState {
    pub(super) instance_id: u64,
    pub(super) writer_owner: Owner,
    pub(super) scope: SessionScope,
    pub(super) driver_scope: SessionScope,
    pub(super) seen_attempts: HashSet<String>,
    next_dispatch_id: u64,
    next_cancel_id: u64,
    pub(super) catalog_entry: CatalogEntry,
    pub(super) effective_capabilities: Capabilities,
    pub(super) lifecycle: SessionLifecycle,
    pub(super) client_attachment: ClientAttachment,
    pub(super) model: Option<ModelSelection>,
    pub(super) draft: String,
    pub(super) turn: ActiveTurnSlot,
    pub(super) submissions: BTreeMap<(String, String), SubmissionState>,
    pub(super) submission_turns: BTreeMap<(String, String), TurnRef>,
    pub(super) queue: VecDeque<QueuedFollowUp>,
    pub(super) queue_status: QueueStatus,
    pub(super) stream: EventStreamBuffer,
    pub(super) writing_event: bool,
    pub(super) pending_error: Option<SessionError>,
    pub(super) uncommitted_driver_events: VecDeque<PendingDriverEvent>,
    pub(super) pending_promotion: Option<QueuedPromotion>,
}

impl ConversationState {
    #[expect(
        clippy::too_many_arguments,
        reason = "initializes conversation ownership, scope, and limits explicitly"
    )]
    pub(super) fn new(
        instance_id: u64,
        writer_owner: Owner,
        scope: SessionScope,
        catalog_entry: CatalogEntry,
        effective_capabilities: Capabilities,
        model: Option<ModelSelection>,
        max_live_buffer: usize,
        lifecycle: SessionLifecycle,
    ) -> Self {
        let mut seen_attempts = HashSet::new();
        seen_attempts.insert(scope.attempt_id.0.as_str().to_owned());
        Self {
            instance_id,
            writer_owner,
            driver_scope: scope.clone(),
            scope,
            seen_attempts,
            next_dispatch_id: 0,
            next_cancel_id: 0,
            catalog_entry,
            effective_capabilities,
            lifecycle,
            client_attachment: ClientAttachment::Attached,
            model,
            draft: String::new(),
            turn: ActiveTurnSlot::Idle,
            submissions: BTreeMap::new(),
            submission_turns: BTreeMap::new(),
            queue: VecDeque::new(),
            queue_status: QueueStatus::Active,
            stream: EventStreamBuffer::new(max_live_buffer),
            writing_event: false,
            pending_error: None,
            uncommitted_driver_events: VecDeque::new(),
            pending_promotion: None,
        }
    }

    pub(super) fn next_dispatch_id(&mut self) -> u64 {
        self.next_dispatch_id = self.next_dispatch_id.wrapping_add(1);
        self.next_dispatch_id
    }

    pub(super) fn next_cancel_id(&mut self) -> u64 {
        self.next_cancel_id = self.next_cancel_id.wrapping_add(1);
        self.next_cancel_id
    }

    pub(super) fn record_submission(&mut self, turn: &TurnRef, state: SubmissionState) {
        let key = turn_key(turn);
        self.submissions.insert(key.clone(), state);
        self.submission_turns.insert(key, turn.clone());
    }

    pub(super) fn submission_state(&self, turn: &TurnRef) -> Option<SubmissionState> {
        self.submissions.get(&turn_key(turn)).copied()
    }

    pub(super) fn has_unconfirmed_turn_id(&self, turn_id: &machina_ipc_protocol::TurnId) -> bool {
        let target = turn_id.0.as_str();
        self.submissions
            .iter()
            .any(|((tid, _), state)| tid == target && *state == SubmissionState::Unconfirmed)
    }

    pub(super) fn unconfirmed_turns(&self) -> Vec<TurnRef> {
        self.submission_turns
            .values()
            .filter(|turn| self.submission_state(turn) == Some(SubmissionState::Unconfirmed))
            .cloned()
            .collect()
    }

    pub(super) fn is_live_writer(&self) -> bool {
        matches!(
            self.lifecycle,
            SessionLifecycle::Starting | SessionLifecycle::Resuming | SessionLifecycle::Ready
        )
    }

    pub(super) fn accepts_driver_origin(
        &self,
        origin: &SessionScope,
        event: &SessionEvent,
    ) -> bool {
        match event {
            SessionEvent::Ready { .. } => origin == &self.driver_scope,
            SessionEvent::Error { .. } => {
                origin == &self.driver_scope
                    || origin == &self.scope
                    || self
                        .turn
                        .tracker()
                        .is_some_and(|tracker| &tracker.dispatch_scope == origin)
            }
            SessionEvent::Turn { turn, .. } => {
                let Some(tracker) = self.turn.tracker() else {
                    return false;
                };
                let Some(expected) = tracker.expected_origin_for(turn) else {
                    return false;
                };
                origin == expected
                    || matches!(
                        &self.turn,
                        ActiveTurnSlot::Cancelling(cancelling) if &cancelling.stop_scope == origin
                    )
            }
        }
    }

    pub(super) fn admission(&self) -> Admission<'_> {
        let pending_req = self.turn.pending();
        let active = match pending_req {
            Some(req) => Some(&req.turn),
            None => self.turn.active_turn_ref(),
        };
        let pending = pending_req.map(|req| match req.kind {
            PendingRequestKind::Permission => Pending::Permission(&req.request_id),
            PendingRequestKind::Input => Pending::Input(&req.request_id),
        });
        Admission {
            scope: &self.scope,
            effective: self.effective_capabilities,
            active,
            pending,
        }
    }

    pub(super) fn snapshot(&self) -> SessionSnapshot {
        SessionSnapshot {
            scope: self.scope.clone(),
            lifecycle: self.lifecycle,
            client_attachment: self.client_attachment,
            effective_capabilities: self.effective_capabilities,
            model: self.model.clone(),
            draft: self.draft.clone(),
            active_turn: self.turn.active_turn_ref().cloned(),
            turn_phase: self.turn.phase(),
            pending_request_id: self.turn.pending().map(|req| req.request_id.clone()),
            queue_len: self.queue.len(),
            queue_status: self.queue_status,
            last_sequence: self.stream.next_sequence,
            delivered_cursor: self.stream.delivered_cursor,
            submissions: self.submissions.clone(),
        }
    }
}
