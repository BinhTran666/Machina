//! Execution-host session supervisor implementing `AgentCatalog` and
//! `HostChannel` over injected catalog, driver, journal, and clock ports.

use super::{
    AdmittedCommand, Clock, SystemClock,
    notify::Signal,
    recovery::{
        ReconciliationEvidence, RecoveredConversation, RecoveredTurnOutcome, recover_conversation,
    },
    state::{
        ActiveTurnSlot, CancellingTracker, ClientAttachment, ConversationState, PendingDriverEvent,
        PendingRequest, PendingRequestKind, QueueStatus, QueuedFollowUp, QueuedPromotion,
        SessionLifecycle, SessionSnapshot, SubmissionState, TurnTracker, validate_catalog_entry,
        validate_model_selection,
    },
};
use crate::{
    agent_catalog::AgentCatalog,
    session_driver::SessionDriver,
    session_journal::{JournalOffset, JournalRecord, RecoverableJournal, SessionJournal},
    transport::HostChannel,
};
use machina_domain::session::{
    Conversation, SessionScope as Owner, WorktreeId as DomainWorktreeId,
};
use machina_ipc_protocol::{
    ActiveTurnSnapshot, ActiveTurnState, Capabilities, CatalogEntry, CatalogQuery, CatalogReply,
    CommandFrame, Delivery, EventFrame, EventOrder, ExecutionHost, HostSessionSnapshot,
    ModelSelection, PermissionDecision, ProtocolVersion, RequestId, SendMode, SessionCommand,
    SessionError, SessionEvent, SessionScope, StopReason, TurnRef, TurnUpdate,
};
use std::{
    collections::{HashMap, HashSet},
    num::NonZeroU32,
    sync::Mutex,
    time::Duration,
};

const READ_PAGE_LIMIT: u32 = 256;

/// Policy and resource limits applied by one execution-host supervisor.
#[derive(Debug, Clone)]
pub struct SupervisorConfig {
    pub host: ExecutionHost,
    pub policy_capabilities: Capabilities,
    pub cancel_timeout: Duration,
    pub max_queue_depth: usize,
    pub max_live_buffer: usize,
    pub allowed_worktrees: Option<HashSet<DomainWorktreeId>>,
}

impl SupervisorConfig {
    #[must_use]
    pub fn for_host(host: ExecutionHost) -> Self {
        Self {
            host,
            policy_capabilities: Capabilities {
                resume: true,
                queue: true,
                steer: true,
                permissions: true,
                input: true,
                attachments: true,
                mcp: true,
                model_selection: true,
                effort: true,
                plans: true,
                context: true,
                child_work: true,
            },
            cancel_timeout: Duration::from_secs(5),
            max_queue_depth: 64,
            max_live_buffer: 256,
            allowed_worktrees: None,
        }
    }
}

/// Result of detaching a desktop client while keeping the host session alive.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DesktopDisconnectReport {
    pub conversation: Conversation,
    pub preserved_active_turn: Option<TurnRef>,
    pub invalidated_requests: Vec<RequestId>,
}

/// Result of attaching a new desktop client attempt to a live host session.
/// Never contains an actionable pending request.
#[derive(Clone, PartialEq, Eq)]
pub struct DesktopReattachReport {
    pub scope: SessionScope,
    pub draft: String,
    pub active_turn: Option<TurnRef>,
    pub expired_requests: Vec<RequestId>,
    pub history: Vec<EventFrame>,
}

/// Result of disconnecting one execution-host session attempt.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionDisconnectReport {
    pub conversation: Conversation,
    pub unconfirmed_turns: Vec<TurnRef>,
    pub interrupted_turn: Option<TurnRef>,
    pub expired_requests: Vec<RequestId>,
}

/// Aggregate result of execution-host loss across all managed sessions.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostDisconnectReport {
    pub disconnected: Vec<SessionDisconnectReport>,
    pub unconfirmed_turns: Vec<TurnRef>,
}

/// Result of recovering a conversation from durable journal state.
#[derive(Clone, PartialEq, Eq)]
pub struct RecoveredSession {
    pub scope: SessionScope,
    pub recovered: RecoveredConversation,
}

/// Action taken when a cancelling turn exceeded its grace deadline.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TimeoutAction {
    pub conversation: Conversation,
    pub turn: TurnRef,
    pub expired_requests: Vec<RequestId>,
}

#[derive(Default)]
struct SupervisorState {
    catalog_cache: HashMap<DomainWorktreeId, Vec<CatalogEntry>>,
    conversations: HashMap<Conversation, ConversationState>,
    claiming: HashSet<Conversation>,
    pumping: bool,
    next_instance_id: u64,
}

impl SupervisorState {
    fn next_instance_id(&mut self) -> u64 {
        self.next_instance_id = self.next_instance_id.wrapping_add(1);
        self.next_instance_id
    }
}

struct PumpGuard<'a> {
    state: &'a Mutex<SupervisorState>,
    notify: &'a Signal,
}

impl Drop for PumpGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.state.lock() {
            guard.pumping = false;
        }
        self.notify.notify_all();
    }
}

struct ClaimGuard<'a> {
    state: &'a Mutex<SupervisorState>,
    conversation: Conversation,
    active: bool,
}

impl<'a> ClaimGuard<'a> {
    fn disarm(&mut self) {
        if self.active {
            if let Ok(mut guard) = self.state.lock() {
                guard.claiming.remove(&self.conversation);
            }
            self.active = false;
        }
    }
}

impl Drop for ClaimGuard<'_> {
    fn drop(&mut self) {
        self.disarm();
    }
}

struct EventWriteGuard<'a> {
    state: &'a Mutex<SupervisorState>,
    notify: &'a Signal,
    conversation: Conversation,
}

impl Drop for EventWriteGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.state.lock()
            && let Some(session) = guard.conversations.get_mut(&self.conversation)
        {
            session.writing_event = false;
        }
        self.notify.notify_all();
    }
}

struct ResumeReservationGuard<'a> {
    state: &'a Mutex<SupervisorState>,
    notify: &'a Signal,
    conversation: Conversation,
    owner: Owner,
    scope: SessionScope,
    instance_id: u64,
    active: bool,
}

impl ResumeReservationGuard<'_> {
    fn disarm(&mut self) {
        self.active = false;
    }
}

impl Drop for ResumeReservationGuard<'_> {
    fn drop(&mut self) {
        if !self.active {
            return;
        }
        let restored = if let Ok(mut guard) = self.state.lock()
            && let Some(session) = guard.conversations.get_mut(&self.conversation)
            && session.instance_id == self.instance_id
            && session.writer_owner == self.owner
            && session.scope == self.scope
            && session.lifecycle == SessionLifecycle::Resuming
        {
            session.lifecycle = SessionLifecycle::Recovered;
            true
        } else {
            false
        };
        if restored {
            self.notify.notify_all();
        }
    }
}

struct ExpiredCancel {
    conv: Conversation,
    instance_id: u64,
    owner: Owner,
    scope: SessionScope,
    cancel_id: u64,
    turn: TurnRef,
    deadline: Duration,
}

struct EventBatch {
    instance_id: u64,
    owner: Owner,
    frame_scope: SessionScope,
    frames: Vec<EventFrame>,
}

enum ResumePlan {
    Reattach {
        effective: Capabilities,
        previous: SessionScope,
        command: CommandFrame,
    },
    Recover {
        command: CommandFrame,
    },
    Reserved {
        owner: Owner,
        instance_id: u64,
        admitted: AdmittedCommand,
        claimed_here: bool,
    },
}

/// Execution-host supervisor managing independent agent conversations.
pub struct AgentSessionService<C, D, J, K = SystemClock> {
    config: SupervisorConfig,
    catalog: C,
    driver: D,
    journal: J,
    clock: K,
    state: Mutex<SupervisorState>,
    notify: Signal,
    managed_host: bool,
}

impl<C, D, J, K> AgentSessionService<C, D, J, K>
where
    C: AgentCatalog,
    D: SessionDriver,
    J: SessionJournal,
    K: Clock,
{
    pub fn new(config: SupervisorConfig, catalog: C, driver: D, journal: J, clock: K) -> Self {
        Self {
            config,
            catalog,
            driver,
            journal,
            clock,
            state: Mutex::new(SupervisorState::default()),
            notify: Signal::default(),
            managed_host: false,
        }
    }

    /// The native host owns the driver pump, durable identities and connection attachments.
    pub(crate) fn with_managed_host(mut self) -> Self {
        self.managed_host = true;
        self
    }

    /// Process peer progress even when there is no desktop long poll.
    pub(crate) async fn drive(&self) -> Result<(), SessionError> {
        loop {
            let (origin, event) = self.driver.next_event().await?;
            if matches!(
                event,
                SessionEvent::Error {
                    error: SessionError::Interrupted
                }
            ) {
                let conv = Owner::from(&origin).conversation;
                let live = self
                    .state
                    .lock()
                    .map_err(|_| SessionError::Unavailable)?
                    .conversations
                    .get(&conv)
                    .is_some_and(|s| {
                        s.is_live_writer() && s.accepts_driver_origin(&origin, &event)
                    });
                if live {
                    self.disconnect_session(&conv).await?;
                }
            } else {
                let conv = Owner::from(&origin).conversation;
                self.ingest_driver_event(origin, event).await?;
                loop {
                    let pending = {
                        let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
                        guard.conversations.get_mut(&conv).and_then(|session| {
                            if !session.is_live_writer() {
                                return None;
                            }
                            session
                                .pending_promotion
                                .take()
                                .map(|item| (session.scope.clone(), session.instance_id, item))
                        })
                    };
                    let Some((scope, instance_id, item)) = pending else {
                        break;
                    };
                    self.run_pending_promotion(&conv, &scope, instance_id, item)
                        .await;
                }
            }
        }
    }

    /// Returns a point-in-time read-only snapshot of a conversation.
    #[must_use]
    pub fn session_snapshot(&self, conversation: &Conversation) -> Option<SessionSnapshot> {
        self.state.lock().ok().and_then(|guard| {
            guard
                .conversations
                .get(conversation)
                .map(ConversationState::snapshot)
        })
    }

    /// Detaches the desktop client while keeping the host turn and writer lease alive.
    pub async fn disconnect_desktop(
        &self,
        conversation: &Conversation,
    ) -> Result<DesktopDisconnectReport, SessionError> {
        let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
        let session = guard
            .conversations
            .get_mut(conversation)
            .ok_or(SessionError::Stale)?;
        if !session.is_live_writer() {
            return Err(SessionError::Stale);
        }
        session.client_attachment = ClientAttachment::Detached;
        let mut invalidated_requests = Vec::new();
        let preserved_active_turn = session.turn.active_turn_ref().cloned();
        if let Some(tracker) = session.turn.tracker_mut() {
            if let Some(req) = tracker.pending.take() {
                invalidated_requests.push(req.request_id.clone());
                tracker.unsettled = Some(req);
            } else if let Some(req) = &tracker.unsettled {
                invalidated_requests.push(req.request_id.clone());
            }
        }
        Ok(DesktopDisconnectReport {
            conversation: conversation.clone(),
            preserved_active_turn,
            invalidated_requests,
        })
    }

    /// Reattaches a fresh desktop client attempt to a surviving host session.
    /// Rotates the writer lease before updating scope so durable writes stay valid.
    /// Never replays a running turn and never revives a prior approval prompt.
    pub async fn reattach_desktop(
        &self,
        new_scope: SessionScope,
    ) -> Result<DesktopReattachReport, SessionError> {
        let mut report = self.rotate_desktop(new_scope, None).await?;
        let conv = Owner::from(&report.scope).conversation;
        let records = self.read_all_records(&conv).await?;
        report.history = recover_conversation(&conv, &records).history;
        Ok(report)
    }

    // A transport Resume returns unit. Do not let a subsequent history read
    // fail after committing the lease but before publishing its new attachment.
    async fn rotate_desktop(
        &self,
        new_scope: SessionScope,
        expected: Option<&SessionScope>,
    ) -> Result<DesktopReattachReport, SessionError> {
        self.check_host(&new_scope)?;
        self.check_worktree(&new_scope.worktree_id.0)?;
        let conv = Owner::from(&new_scope).conversation;
        let new_owner = Owner::from(&new_scope);
        let (old_owner, instance_id) = {
            let guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
            let session = guard.conversations.get(&conv).ok_or(SessionError::Stale)?;
            if !session.is_live_writer() || expected.is_some_and(|old| old != &session.scope) {
                return Err(SessionError::Stale);
            }
            if session.scope.attempt_id == new_scope.attempt_id {
                return Err(SessionError::Conflict);
            }
            if session
                .seen_attempts
                .contains(new_scope.attempt_id.0.as_str())
            {
                return Err(SessionError::Stale);
            }
            (session.writer_owner.clone(), session.instance_id)
        };
        self.journal.rotate_lease(&old_owner, &new_owner).await?;
        let reattached = {
            let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
            let Some(session) = guard.conversations.get_mut(&conv) else {
                return Err(SessionError::Stale);
            };
            if session.instance_id != instance_id
                || !session.is_live_writer()
                || session.writer_owner != old_owner
            {
                None
            } else {
                let mut expired = Vec::new();
                if let Some(tracker) = session.turn.tracker_mut() {
                    if let Some(req) = tracker.pending.take() {
                        let id = req.request_id.0.as_str().to_owned();
                        tracker.seen_requests.insert(id.clone());
                        tracker.expired_requests.insert(id);
                        expired.push(req.request_id);
                    }
                    if let Some(req) = tracker.unsettled.take() {
                        let id = req.request_id.0.as_str().to_owned();
                        tracker.seen_requests.insert(id.clone());
                        tracker.expired_requests.insert(id);
                        expired.push(req.request_id);
                    }
                }
                session.writer_owner = new_owner.clone();
                session.scope = new_scope.clone();
                session
                    .seen_attempts
                    .insert(new_scope.attempt_id.0.as_str().to_owned());
                session.client_attachment = ClientAttachment::Attached;
                session.stream.reset_for_new_attempt();
                if let Some(pending_promo) = session.pending_promotion.take()
                    && matches!(
                        &session.turn,
                        ActiveTurnSlot::PersistingIntent(t)
                            if t.dispatch_id == pending_promo.dispatch_id
                    )
                {
                    let turn = pending_promo.follow_up.turn.clone();
                    session.turn = ActiveTurnSlot::Idle;
                    session.queue.push_front(pending_promo.follow_up);
                    session.record_submission(&turn, SubmissionState::Queued);
                    session.pending_promotion = Self::prepare_next_promotion(session);
                }
                Some((
                    session.draft.clone(),
                    session.turn.active_turn_ref().cloned(),
                    expired,
                ))
            }
        };
        let Some((draft, active_turn, expired_requests)) = reattached else {
            if self.journal.release(&new_owner).await.is_err() {
                // Preserve stale error when losing a concurrent reattach/disconnect race.
            }
            return Err(SessionError::Stale);
        };
        self.notify.notify_all();
        for request_id in &expired_requests {
            self.driver
                .cancel_expired_request(&new_scope, request_id)
                .await;
        }
        Ok(DesktopReattachReport {
            scope: new_scope,
            draft,
            active_turn,
            expired_requests,
            history: Vec::new(),
        })
    }

    /// Disconnects a single conversation on driver or session loss.
    pub async fn disconnect_session(
        &self,
        conversation: &Conversation,
    ) -> Result<SessionDisconnectReport, SessionError> {
        let (owner, report, unacked_turn, prior_scope, prior_seq) = {
            let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
            let session = guard
                .conversations
                .get_mut(conversation)
                .ok_or(SessionError::Stale)?;
            Self::disconnect_state(session)
        };
        if let Some(turn) = unacked_turn {
            self.append_delivery_best_effort(
                &owner,
                &prior_scope,
                prior_seq,
                turn,
                Delivery::Unconfirmed,
            )
            .await;
        }
        if self.journal.release(&owner).await.is_err() {
            // Preserve the disconnect report even if releasing an already-lost lease fails.
        }
        self.notify.notify_all();
        Ok(report)
    }

    /// Disconnects every live session because the execution host itself was lost.
    pub async fn disconnect_host(&self) -> Result<HostDisconnectReport, SessionError> {
        let pending_disconnects = {
            let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
            let keys: Vec<Conversation> = guard
                .conversations
                .iter()
                .filter(|(_, state)| {
                    !matches!(
                        state.lifecycle,
                        SessionLifecycle::Disconnected | SessionLifecycle::Closed
                    )
                })
                .map(|(conv, _)| conv.clone())
                .collect();
            let mut items = Vec::with_capacity(keys.len());
            for key in keys {
                if let Some(session) = guard.conversations.get_mut(&key) {
                    items.push(Self::disconnect_state(session));
                }
            }
            items
        };

        let mut disconnected = Vec::with_capacity(pending_disconnects.len());
        let mut unconfirmed_turns = Vec::new();
        for (owner, report, unacked_turn, prior_scope, prior_seq) in pending_disconnects {
            if let Some(turn) = unacked_turn {
                self.append_delivery_best_effort(
                    &owner,
                    &prior_scope,
                    prior_seq,
                    turn,
                    Delivery::Unconfirmed,
                )
                .await;
            }
            if self.journal.release(&owner).await.is_err() {
                // Continue disconnecting remaining conversations and releasing leases.
            }
            unconfirmed_turns.extend(report.unconfirmed_turns.iter().cloned());
            disconnected.push(report);
        }
        self.notify.notify_all();
        Ok(HostDisconnectReport {
            disconnected,
            unconfirmed_turns,
        })
    }

    /// Recovers durable history, draft, and unconfirmed turns under an exclusive writer lease.
    /// Dispatches zero commands to the driver and restores zero actionable approvals.
    pub async fn recover_session(
        &self,
        scope: SessionScope,
    ) -> Result<RecoveredSession, SessionError> {
        self.check_host(&scope)?;
        self.check_worktree(&scope.worktree_id.0)?;
        let owner = Owner::from(&scope);
        let entry = self.resolve_catalog_entry(&scope).await?;
        let policy_caps = validate_catalog_entry(&entry, self.config.policy_capabilities)?;

        let claim_guard = self.begin_claim(&owner.conversation)?;
        self.journal.claim(&owner).await?;
        self.recover_session_after_claim(scope, owner, entry, policy_caps, claim_guard)
            .await
    }

    /// Explicitly takes over writer ownership for recovery, fencing any stale writer.
    /// Dispatches zero commands to the driver and restores zero actionable approvals.
    pub async fn recover_session_with_takeover(
        &self,
        scope: SessionScope,
    ) -> Result<RecoveredSession, SessionError>
    where
        J: RecoverableJournal,
    {
        self.check_host(&scope)?;
        self.check_worktree(&scope.worktree_id.0)?;
        let owner = Owner::from(&scope);
        let entry = self.resolve_catalog_entry(&scope).await?;
        let policy_caps = validate_catalog_entry(&entry, self.config.policy_capabilities)?;

        let claim_guard = self.begin_claim(&owner.conversation)?;
        self.journal.claim_recovery(&owner).await?;
        self.recover_session_after_claim(scope, owner, entry, policy_caps, claim_guard)
            .await
    }

    async fn recover_session_after_claim(
        &self,
        scope: SessionScope,
        owner: Owner,
        entry: CatalogEntry,
        policy_caps: Capabilities,
        mut claim_guard: ClaimGuard<'_>,
    ) -> Result<RecoveredSession, SessionError> {
        let records = match self.read_all_records(&owner.conversation).await {
            Ok(records) => records,
            Err(err) => {
                if self.journal.release(&owner).await.is_err() {
                    // Return the primary read error.
                }
                return Err(err);
            }
        };
        let recovered = recover_conversation(&owner.conversation, &records);
        let effective = if recovered.has_ready_capabilities {
            policy_caps.intersect(recovered.capabilities)
        } else {
            policy_caps
        };
        let mut state = ConversationState::new(
            0,
            owner,
            scope.clone(),
            entry,
            effective,
            recovered.model.clone(),
            self.config.max_live_buffer,
            SessionLifecycle::Recovered,
        );
        for record in &records {
            let record_scope = match record {
                JournalRecord::Intent(cmd) => &cmd.scope,
                JournalRecord::Event(ev) => &ev.scope,
            };
            state
                .seen_attempts
                .insert(record_scope.attempt_id.0.as_str().to_owned());
        }
        state.draft.clone_from(&recovered.draft);
        state.queue_status = QueueStatus::Paused;
        for turn in &recovered.turns {
            let mapped = match turn.outcome {
                RecoveredTurnOutcome::Queued => {
                    state.queue.push_back(QueuedFollowUp {
                        turn: turn.turn.clone(),
                        text: turn.prompt.clone(),
                        attachments: turn.attachments.clone(),
                    });
                    SubmissionState::Queued
                }
                RecoveredTurnOutcome::NotSent => SubmissionState::NotSent,
                RecoveredTurnOutcome::Unconfirmed => SubmissionState::Unconfirmed,
                RecoveredTurnOutcome::InterruptedAfterAck => SubmissionState::Acknowledged,
                RecoveredTurnOutcome::Completed(reason) => SubmissionState::Completed(reason),
                RecoveredTurnOutcome::Failed(error) => SubmissionState::Failed(error),
            };
            state.record_submission(&turn.turn, mapped);
        }

        let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
        state.instance_id = guard.next_instance_id();
        guard
            .conversations
            .insert(Owner::from(&scope).conversation, state);
        drop(guard);
        claim_guard.disarm();
        self.notify.notify_all();
        Ok(RecoveredSession { scope, recovered })
    }

    /// Applies affirmative external evidence to an `Unconfirmed` submission.
    /// `Inconclusive` leaves retry locked.
    pub async fn reconcile_submission(
        &self,
        scope: &SessionScope,
        turn: &TurnRef,
        evidence: ReconciliationEvidence,
    ) -> Result<Delivery, SessionError> {
        self.check_host(scope)?;
        let conv = Owner::from(scope).conversation;
        let Some(_event_guard) = self.acquire_event_write(&conv).await? else {
            return Err(SessionError::Stale);
        };
        let (owner, next_seq, new_delivery, new_state) = {
            let guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
            let session = guard.conversations.get(&conv).ok_or(SessionError::Stale)?;
            if &session.scope != scope {
                return Err(SessionError::Stale);
            }
            if session.submission_state(turn) != Some(SubmissionState::Unconfirmed) {
                return Err(SessionError::Conflict);
            }
            let (delivery, state) = match evidence {
                ReconciliationEvidence::Inconclusive => return Ok(Delivery::Unconfirmed),
                ReconciliationEvidence::ConfirmedDelivered => {
                    (Delivery::Acknowledged, SubmissionState::Acknowledged)
                }
                ReconciliationEvidence::ConfirmedNotDelivered => {
                    (Delivery::NotSent, SubmissionState::NotSent)
                }
            };
            let seq = next_order(session.stream.next_sequence)?;
            (session.writer_owner.clone(), seq, delivery, state)
        };
        let frame = EventFrame {
            protocol_version: ProtocolVersion,
            scope: scope.clone(),
            sequence: EventOrder(next_seq),
            event: SessionEvent::Turn {
                turn: turn.clone(),
                update: TurnUpdate::Delivery {
                    state: new_delivery,
                },
            },
        };
        self.journal
            .append(&owner, JournalRecord::Event(frame.clone()))
            .await?;
        let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
        if let Some(session) = guard.conversations.get_mut(&conv)
            && &session.scope == scope
        {
            session.record_submission(turn, new_state);
            session.stream.push(frame);
        }
        drop(guard);
        self.notify.notify_all();
        Ok(new_delivery)
    }

    /// Resumes a paused follow-up queue and promotes its head if the turn slot is idle.
    pub async fn resume_queue(
        &self,
        scope: &SessionScope,
    ) -> Result<Option<TurnRef>, SessionError> {
        self.check_host(scope)?;
        let conv = Owner::from(scope).conversation;
        let promotion = {
            let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
            let session = guard
                .conversations
                .get_mut(&conv)
                .ok_or(SessionError::Stale)?;
            if &session.scope != scope {
                return Err(SessionError::Stale);
            }
            if session.lifecycle != SessionLifecycle::Ready {
                return Err(SessionError::Stale);
            }
            session.queue_status = QueueStatus::Active;
            Self::prepare_next_promotion(session)
        };
        match promotion {
            Some(item) => {
                let turn = item.follow_up.turn.clone();
                self.execute_promotion(&conv, item).await?;
                Ok(Some(turn))
            }
            None => Ok(None),
        }
    }

    /// Checks every cancelling turn against the injected monotonic clock and
    /// retires attempts that exceeded `cancel_timeout`.
    pub async fn check_timeouts(&self) -> Result<Vec<TimeoutAction>, SessionError> {
        let now = self.clock.now();
        let expired: Vec<ExpiredCancel> = {
            let guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
            guard
                .conversations
                .iter()
                .filter_map(|(conv, session)| match &session.turn {
                    ActiveTurnSlot::Cancelling(cancelling) if now >= cancelling.deadline => {
                        Some(ExpiredCancel {
                            conv: conv.clone(),
                            instance_id: session.instance_id,
                            owner: session.writer_owner.clone(),
                            scope: session.scope.clone(),
                            cancel_id: cancelling.cancel_id,
                            turn: cancelling.tracker.turn.clone(),
                            deadline: cancelling.deadline,
                        })
                    }
                    ActiveTurnSlot::Idle
                    | ActiveTurnSlot::PersistingIntent(_)
                    | ActiveTurnSlot::Dispatching(_)
                    | ActiveTurnSlot::AwaitingAck(_)
                    | ActiveTurnSlot::Running(_)
                    | ActiveTurnSlot::Cancelling(_) => None,
                })
                .collect()
        };

        let mut actions = Vec::with_capacity(expired.len());
        for candidate in expired {
            if let Some(action) = self.retire_if_expired(candidate).await? {
                actions.push(action);
            }
        }
        if !actions.is_empty() {
            self.notify.notify_all();
        }
        Ok(actions)
    }

    async fn retire_if_expired(
        &self,
        candidate: ExpiredCancel,
    ) -> Result<Option<TimeoutAction>, SessionError> {
        let has_uncommitted = self
            .state
            .lock()
            .map_err(|_| SessionError::Unavailable)?
            .conversations
            .get(&candidate.conv)
            .is_some_and(|session| !session.uncommitted_driver_events.is_empty());
        if has_uncommitted
            && self
                .flush_uncommitted_driver_events(&candidate.conv, false)
                .await
                .is_err()
        {
            // Proceed to timeout evaluation even if flushing fails.
        }
        let Some(_event_guard) = self.acquire_event_write(&candidate.conv).await? else {
            return Ok(None);
        };
        let (fresh_seq, unsettled) = {
            let guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
            let now = self.clock.now();
            match guard.conversations.get(&candidate.conv) {
                Some(session) if matches_expired_cancel(session, &candidate, now) => {
                    let unsettled = match &session.turn {
                        ActiveTurnSlot::Cancelling(c) => c.tracker.unsettled.clone(),
                        ActiveTurnSlot::Idle
                        | ActiveTurnSlot::PersistingIntent(_)
                        | ActiveTurnSlot::Dispatching(_)
                        | ActiveTurnSlot::AwaitingAck(_)
                        | ActiveTurnSlot::Running(_) => return Ok(None),
                    };
                    (session.stream.next_sequence, unsettled)
                }
                Some(_) | None => return Ok(None),
            }
        };
        let (frames, expired_requests) =
            build_timeout_frames(&candidate.scope, fresh_seq, &candidate.turn, unsettled);
        let mut appended = Vec::with_capacity(frames.len());
        for frame in frames {
            if self
                .journal
                .append(&candidate.owner, JournalRecord::Event(frame.clone()))
                .await
                .is_err()
            {
                break;
            }
            appended.push(frame);
        }
        let retired = {
            let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
            let now = self.clock.now();
            if let Some(session) = guard.conversations.get_mut(&candidate.conv)
                && matches_expired_cancel(session, &candidate, now)
            {
                for frame in appended {
                    session.stream.push(frame);
                }
                session.record_submission(
                    &candidate.turn,
                    SubmissionState::Failed(SessionError::Timeout),
                );
                session.turn = ActiveTurnSlot::Idle;
                session.queue_status = QueueStatus::Paused;
                session.lifecycle = SessionLifecycle::Disconnected;
                session.uncommitted_driver_events.clear();
                session.pending_promotion = None;
                true
            } else {
                false
            }
        };
        if !retired {
            return Ok(None);
        }
        if self.journal.release(&candidate.owner).await.is_err() {
            // Keep session retired and report timeout action.
        }
        Ok(Some(TimeoutAction {
            conversation: candidate.conv,
            turn: candidate.turn,
            expired_requests,
        }))
    }

    /// Gracefully closes an active or recovered session and releases its writer lease.
    pub async fn close_session(&self, scope: &SessionScope) -> Result<(), SessionError> {
        self.check_host(scope)?;
        let conv = Owner::from(scope).conversation;
        let owner = {
            let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
            let session = guard
                .conversations
                .get_mut(&conv)
                .ok_or(SessionError::Stale)?;
            if &session.scope != scope {
                return Err(SessionError::Stale);
            }
            session.lifecycle = SessionLifecycle::Closed;
            session.turn = ActiveTurnSlot::Idle;
            session.uncommitted_driver_events.clear();
            session.pending_promotion = None;
            session.writer_owner.clone()
        };
        self.journal.release(&owner).await?;
        self.notify.notify_all();
        Ok(())
    }

    fn check_host(&self, scope: &SessionScope) -> Result<(), SessionError> {
        if scope.host != self.config.host {
            return Err(SessionError::Stale);
        }
        Ok(())
    }

    fn check_worktree(&self, worktree: &DomainWorktreeId) -> Result<(), SessionError> {
        if let Some(allowed) = &self.config.allowed_worktrees
            && !allowed.contains(worktree)
        {
            return Err(SessionError::Invalid);
        }
        Ok(())
    }

    async fn acquire_event_write(
        &self,
        conversation: &Conversation,
    ) -> Result<Option<EventWriteGuard<'_>>, SessionError> {
        loop {
            let wait_version = {
                let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
                let Some(session) = guard.conversations.get_mut(conversation) else {
                    return Ok(None);
                };
                if !session.writing_event {
                    session.writing_event = true;
                    return Ok(Some(EventWriteGuard {
                        state: &self.state,
                        notify: &self.notify,
                        conversation: conversation.clone(),
                    }));
                }
                self.notify.version()
            };
            let _next_ver = self.notify.wait_since(wait_version).await;
        }
    }

    fn begin_claim(&self, conversation: &Conversation) -> Result<ClaimGuard<'_>, SessionError> {
        let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
        if guard
            .conversations
            .get(conversation)
            .is_some_and(ConversationState::is_live_writer)
            || guard.claiming.contains(conversation)
        {
            return Err(SessionError::Conflict);
        }
        guard.claiming.insert(conversation.clone());
        Ok(ClaimGuard {
            state: &self.state,
            conversation: conversation.clone(),
            active: true,
        })
    }

    async fn resolve_catalog_entry(
        &self,
        scope: &SessionScope,
    ) -> Result<CatalogEntry, SessionError> {
        let cached = self.state.lock().ok().and_then(|guard| {
            guard
                .catalog_cache
                .get(&scope.worktree_id.0)
                .and_then(|entries| {
                    entries
                        .iter()
                        .find(|entry| {
                            entry.provider_id == scope.provider_id
                                && entry.profile_id == scope.profile_id
                        })
                        .cloned()
                })
        });
        if let Some(entry) = cached {
            return Ok(entry);
        }
        let query = CatalogQuery {
            protocol_version: ProtocolVersion,
            host: scope.host.clone(),
            worktree_id: scope.worktree_id.clone(),
            attempt_id: scope.attempt_id.clone(),
        };
        let reply = self.discover(query).await?;
        reply
            .entries
            .into_iter()
            .find(|entry| {
                entry.provider_id == scope.provider_id && entry.profile_id == scope.profile_id
            })
            .ok_or(SessionError::Unavailable)
    }

    async fn read_all_records(
        &self,
        conversation: &Conversation,
    ) -> Result<Vec<JournalRecord>, SessionError> {
        let mut records = Vec::new();
        let mut offset = 0_u64;
        loop {
            let page = self
                .journal
                .read(conversation, JournalOffset(offset), READ_PAGE_LIMIT)
                .await?;
            if page.is_empty() {
                break;
            }
            let count = page.len();
            records.extend(page);
            offset = offset
                .checked_add(u64::try_from(count).map_err(|_| SessionError::Invalid)?)
                .ok_or(SessionError::Invalid)?;
        }
        Ok(records)
    }

    fn disconnect_state(
        session: &mut ConversationState,
    ) -> (
        Owner,
        SessionDisconnectReport,
        Option<TurnRef>,
        SessionScope,
        u32,
    ) {
        let owner = session.writer_owner.clone();
        let prior_scope = session.scope.clone();
        let prior_seq = session.stream.next_sequence;
        let mut expired_requests = Vec::new();
        let mut unacked_turn = None;
        let mut interrupted_turn = None;
        let mut active_slot = std::mem::replace(&mut session.turn, ActiveTurnSlot::Idle);
        if let Some(tracker) = active_slot.tracker_mut() {
            if let Some(req) = tracker.pending.take() {
                expired_requests.push(req.request_id);
            }
            if let Some(req) = tracker.unsettled.take() {
                expired_requests.push(req.request_id);
            }
        }
        match active_slot {
            ActiveTurnSlot::Idle => {}
            ActiveTurnSlot::PersistingIntent(tracker) => {
                session.record_submission(&tracker.turn, SubmissionState::NotSent);
            }
            ActiveTurnSlot::Dispatching(tracker) | ActiveTurnSlot::AwaitingAck(tracker) => {
                session.record_submission(&tracker.turn, SubmissionState::Unconfirmed);
                unacked_turn = Some(tracker.turn);
            }
            ActiveTurnSlot::Running(tracker) => {
                interrupted_turn = Some(tracker.turn);
            }
            ActiveTurnSlot::Cancelling(cancelling) => {
                interrupted_turn = Some(cancelling.tracker.turn);
            }
        }
        session.queue_status = QueueStatus::Paused;
        session.lifecycle = SessionLifecycle::Disconnected;
        session.uncommitted_driver_events.clear();
        session.pending_promotion = None;
        let report = SessionDisconnectReport {
            conversation: owner.conversation.clone(),
            unconfirmed_turns: session.unconfirmed_turns(),
            interrupted_turn,
            expired_requests,
        };
        (owner, report, unacked_turn, prior_scope, prior_seq)
    }

    async fn append_delivery_best_effort(
        &self,
        owner: &Owner,
        scope: &SessionScope,
        prior_seq: u32,
        turn: TurnRef,
        state: Delivery,
    ) {
        let Ok(seq) = next_order(prior_seq) else {
            return;
        };
        let frame = EventFrame {
            protocol_version: ProtocolVersion,
            scope: scope.clone(),
            sequence: EventOrder(seq),
            event: SessionEvent::Turn {
                turn,
                update: TurnUpdate::Delivery { state },
            },
        };
        if self
            .journal
            .append(owner, JournalRecord::Event(frame))
            .await
            .is_err()
        {
            // Keep the authoritative in-memory state even if persistence fails during loss.
        }
    }

    async fn submit_start(
        &self,
        command: CommandFrame,
        model: Option<ModelSelection>,
    ) -> Result<(), SessionError> {
        self.check_worktree(&command.scope.worktree_id.0)?;
        let scope = command.scope.clone();
        let owner = Owner::from(&scope);
        let entry = self.resolve_catalog_entry(&scope).await?;
        let effective = validate_catalog_entry(&entry, self.config.policy_capabilities)?;
        let admission = super::Admission {
            scope: &scope,
            effective,
            active: None,
            pending: None,
        };
        let admitted = admission.admit(command)?;
        if let Some(selected) = &model {
            validate_model_selection(&entry, effective, selected)?;
        }

        let mut claim_guard = self.begin_claim(&owner.conversation)?;
        self.journal.claim(&owner).await?;
        // Never reset submission history by starting over with a durable identity.
        if self.managed_host {
            match self
                .journal
                .read(&owner.conversation, JournalOffset(0), 1)
                .await
            {
                Ok(records) if records.is_empty() => {}
                result => {
                    self.journal.release(&owner).await?;
                    return Err(result.err().unwrap_or(SessionError::Conflict));
                }
            }
        }
        if let Err(err) = self
            .journal
            .append(&owner, JournalRecord::Intent(admitted.frame().clone()))
            .await
        {
            if self.journal.release(&owner).await.is_err() {
                // Preserve the primary journal error.
            }
            return Err(err);
        }

        let scope = admitted.frame().scope.clone();
        let conv = owner.conversation.clone();
        let instance_id = {
            let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
            let instance_id = guard.next_instance_id();
            let session = ConversationState::new(
                instance_id,
                owner.clone(),
                scope.clone(),
                entry,
                effective,
                model,
                self.config.max_live_buffer,
                SessionLifecycle::Starting,
            );
            guard.conversations.insert(conv.clone(), session);
            instance_id
        };
        claim_guard.disarm();
        if let Err(err) = self.driver.dispatch(admitted).await {
            let should_release = {
                let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
                if let Some(existing) = guard.conversations.get_mut(&conv)
                    && existing.instance_id == instance_id
                    && existing.writer_owner == owner
                    && existing.scope == scope
                    && existing.lifecycle == SessionLifecycle::Starting
                {
                    existing.lifecycle = SessionLifecycle::Disconnected;
                    existing.queue_status = QueueStatus::Paused;
                    true
                } else {
                    false
                }
            };
            if should_release {
                if self.journal.release(&owner).await.is_err() {
                    // Preserve driver dispatch error.
                }
                self.notify.notify_all();
            }
            return Err(err);
        }
        Ok(())
    }

    async fn prepare_command(&self, command: &CommandFrame) -> Result<(), SessionError> {
        let _timed_out = self.check_timeouts().await?;
        self.check_host(&command.scope)?;
        let conv = Owner::from(&command.scope).conversation;
        let has_uncommitted = self
            .state
            .lock()
            .map_err(|_| SessionError::Unavailable)?
            .conversations
            .get(&conv)
            .is_some_and(|session| !session.uncommitted_driver_events.is_empty());
        if has_uncommitted {
            self.flush_uncommitted_driver_events(&conv, true).await?;
        }
        Ok(())
    }

    async fn submit_resume(
        &self,
        command: CommandFrame,
        attached: Option<&SessionScope>,
    ) -> Result<(), SessionError> {
        self.check_worktree(&command.scope.worktree_id.0)?;
        let scope = command.scope.clone();
        let conv = Owner::from(&scope).conversation;
        let plan = self.plan_resume(&conv, &scope, command, attached)?;
        let (owner, instance_id, admitted, claimed_here) = match plan {
            ResumePlan::Reattach {
                effective,
                previous,
                command,
            } => {
                let admission = super::Admission {
                    scope: &scope,
                    effective,
                    active: None,
                    pending: None,
                };
                let _checked = admission.admit(command)?;
                self.rotate_desktop(scope, Some(&previous)).await?;
                return Ok(());
            }
            ResumePlan::Reserved {
                owner,
                instance_id,
                admitted,
                claimed_here,
            } => (owner, instance_id, admitted, claimed_here),
            // The journal contains desktop IDs only. Do not manufacture an ACP
            // session ID or append a resume intent for an unrelated identity.
            ResumePlan::Recover { .. } if self.managed_host => {
                return Err(SessionError::Unsupported);
            }
            ResumePlan::Recover { command } => {
                let _recovered = self.recover_session(scope.clone()).await?;
                self.reserve_recovered_resume(&conv, &scope, command)
                    .await?
            }
        };

        let mut resume_guard = ResumeReservationGuard {
            state: &self.state,
            notify: &self.notify,
            conversation: conv.clone(),
            owner: owner.clone(),
            scope: scope.clone(),
            instance_id,
            active: true,
        };
        if let Err(err) = self
            .journal
            .append(&owner, JournalRecord::Intent(admitted.frame().clone()))
            .await
        {
            resume_guard.disarm();
            self.rollback_resume_after_append_error(
                &conv,
                instance_id,
                &owner,
                &scope,
                claimed_here,
            )
            .await;
            return Err(err);
        }
        if !self.is_active_resuming(&conv, instance_id, &owner, &scope)? {
            resume_guard.disarm();
            return Err(SessionError::Stale);
        }
        resume_guard.disarm();
        if let Err(err) = self.driver.dispatch(admitted).await {
            self.disconnect_if_resuming(&conv, instance_id, &owner, &scope)
                .await?;
            return Err(err);
        }
        Ok(())
    }

    fn plan_resume(
        &self,
        conv: &Conversation,
        scope: &SessionScope,
        command: CommandFrame,
        attached: Option<&SessionScope>,
    ) -> Result<ResumePlan, SessionError> {
        let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
        match guard.conversations.get_mut(conv) {
            Some(session)
                if session.is_live_writer()
                    && match attached {
                        Some(previous) => {
                            session.client_attachment == ClientAttachment::Attached
                                && previous == &session.scope
                        }
                        None => session.client_attachment == ClientAttachment::Detached,
                    } =>
            {
                Ok(ResumePlan::Reattach {
                    previous: session.scope.clone(),
                    effective: session.effective_capabilities,
                    command,
                })
            }
            Some(session) if session.is_live_writer() => Err(SessionError::Conflict),
            Some(session)
                if session.lifecycle == SessionLifecycle::Recovered && &session.scope == scope =>
            {
                let admitted = session.admission().admit(command)?;
                let owner = session.writer_owner.clone();
                let instance_id = session.instance_id;
                session.lifecycle = SessionLifecycle::Resuming;
                Ok(ResumePlan::Reserved {
                    owner,
                    instance_id,
                    admitted,
                    claimed_here: false,
                })
            }
            Some(_) | None => Ok(ResumePlan::Recover { command }),
        }
    }

    fn is_active_resuming(
        &self,
        conv: &Conversation,
        instance_id: u64,
        owner: &Owner,
        scope: &SessionScope,
    ) -> Result<bool, SessionError> {
        let guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
        Ok(guard.conversations.get(conv).is_some_and(|session| {
            session.instance_id == instance_id
                && session.writer_owner == *owner
                && session.scope == *scope
                && session.lifecycle == SessionLifecycle::Resuming
        }))
    }

    async fn disconnect_if_resuming(
        &self,
        conv: &Conversation,
        instance_id: u64,
        owner: &Owner,
        scope: &SessionScope,
    ) -> Result<(), SessionError> {
        let should_release = {
            let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
            if let Some(session) = guard.conversations.get_mut(conv)
                && session.instance_id == instance_id
                && session.writer_owner == *owner
                && session.scope == *scope
                && session.lifecycle == SessionLifecycle::Resuming
            {
                session.lifecycle = SessionLifecycle::Disconnected;
                session.queue_status = QueueStatus::Paused;
                true
            } else {
                false
            }
        };
        if should_release {
            if self.journal.release(owner).await.is_err() {
                // Preserve driver dispatch error.
            }
            self.notify.notify_all();
        }
        Ok(())
    }

    async fn reserve_recovered_resume(
        &self,
        conv: &Conversation,
        scope: &SessionScope,
        command: CommandFrame,
    ) -> Result<(Owner, u64, AdmittedCommand, bool), SessionError> {
        let admission_result = {
            let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
            let session = guard
                .conversations
                .get_mut(conv)
                .ok_or(SessionError::Stale)?;
            if session.is_live_writer() {
                return Err(SessionError::Conflict);
            }
            if session.lifecycle != SessionLifecycle::Recovered || &session.scope != scope {
                return Err(SessionError::Stale);
            }
            let owner = session.writer_owner.clone();
            let instance_id = session.instance_id;
            match session.admission().admit(command) {
                Ok(admitted) => {
                    session.lifecycle = SessionLifecycle::Resuming;
                    Ok((owner, instance_id, admitted, true))
                }
                Err(err) => {
                    session.lifecycle = SessionLifecycle::Disconnected;
                    session.queue_status = QueueStatus::Paused;
                    Err((owner, err))
                }
            }
        };
        match admission_result {
            Ok(reserved) => Ok(reserved),
            Err((owner, err)) => {
                if self.journal.release(&owner).await.is_err() {
                    // Preserve primary admission error.
                }
                self.notify.notify_all();
                Err(err)
            }
        }
    }

    async fn rollback_resume_after_append_error(
        &self,
        conv: &Conversation,
        instance_id: u64,
        owner: &Owner,
        scope: &SessionScope,
        claimed_here: bool,
    ) {
        let should_release = match self.state.lock() {
            Ok(mut guard) => {
                if let Some(session) = guard.conversations.get_mut(conv)
                    && session.instance_id == instance_id
                    && session.writer_owner == *owner
                    && session.scope == *scope
                    && session.lifecycle == SessionLifecycle::Resuming
                {
                    if claimed_here {
                        session.lifecycle = SessionLifecycle::Disconnected;
                        session.queue_status = QueueStatus::Paused;
                        true
                    } else {
                        session.lifecycle = SessionLifecycle::Recovered;
                        false
                    }
                } else {
                    false
                }
            }
            Err(_) => false,
        };
        if should_release && self.journal.release(owner).await.is_err() {
            // Preserve the primary journal append error.
        }
        self.notify.notify_all();
    }

    async fn submit_select_model(
        &self,
        command: CommandFrame,
        model: ModelSelection,
    ) -> Result<(), SessionError> {
        let conv = Owner::from(&command.scope).conversation;
        let (owner, admitted) = {
            let guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
            let session = guard.conversations.get(&conv).ok_or(SessionError::Stale)?;
            if session.lifecycle != SessionLifecycle::Ready
                || session.client_attachment != ClientAttachment::Attached
            {
                return Err(SessionError::Stale);
            }
            let admitted = session.admission().admit(command)?;
            validate_model_selection(
                &session.catalog_entry,
                session.effective_capabilities,
                &model,
            )?;
            (session.writer_owner.clone(), admitted)
        };
        let scope = admitted.frame().scope.clone();
        self.journal
            .append(&owner, JournalRecord::Intent(admitted.frame().clone()))
            .await?;
        self.driver.dispatch(admitted).await?;
        let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
        if let Some(session) = guard.conversations.get_mut(&conv)
            && session.scope == scope
            && session.writer_owner == owner
        {
            session.model = Some(model);
        }
        Ok(())
    }

    async fn submit_save_draft(
        &self,
        command: CommandFrame,
        text: String,
    ) -> Result<(), SessionError> {
        let conv = Owner::from(&command.scope).conversation;
        let (owner, admitted) = {
            let guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
            let session = guard.conversations.get(&conv).ok_or(SessionError::Stale)?;
            if !matches!(
                session.lifecycle,
                SessionLifecycle::Starting
                    | SessionLifecycle::Resuming
                    | SessionLifecycle::Ready
                    | SessionLifecycle::Recovered
            ) {
                return Err(SessionError::Stale);
            }
            let admitted = session.admission().admit(command)?;
            (session.writer_owner.clone(), admitted)
        };
        let scope = admitted.frame().scope.clone();
        self.journal
            .append(&owner, JournalRecord::Intent(admitted.frame().clone()))
            .await?;
        let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
        if let Some(session) = guard.conversations.get_mut(&conv)
            && session.scope == scope
            && session.writer_owner == owner
        {
            session.draft = text;
        }
        Ok(())
    }

    async fn submit_turn(
        &self,
        command: CommandFrame,
        turn: TurnRef,
        mode: SendMode,
        text: String,
        attachments: Vec<machina_ipc_protocol::AttachmentId>,
    ) -> Result<(), SessionError> {
        match mode {
            SendMode::Send => self.submit_send(command, turn).await,
            SendMode::Queue => self.submit_queue(command, turn, text, attachments).await,
            SendMode::Steer => self.submit_steer(command, turn).await,
        }
    }

    async fn submit_send(&self, command: CommandFrame, turn: TurnRef) -> Result<(), SessionError> {
        let conv = Owner::from(&command.scope).conversation;
        let (owner, instance_id, dispatch_id, admitted) = {
            let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
            let session = guard
                .conversations
                .get_mut(&conv)
                .ok_or(SessionError::Stale)?;
            let admitted = session.admission().admit(command)?;
            match session.submission_state(&turn) {
                None | Some(SubmissionState::NotSent) => {}
                Some(
                    SubmissionState::Queued
                    | SubmissionState::Unconfirmed
                    | SubmissionState::Acknowledged
                    | SubmissionState::Completed(_)
                    | SubmissionState::Failed(_),
                ) => return Err(SessionError::Conflict),
            }
            if session.has_unconfirmed_turn_id(&turn.turn_id) {
                return Err(SessionError::Conflict);
            }
            if session.lifecycle != SessionLifecycle::Ready {
                return Err(SessionError::Stale);
            }
            if !matches!(session.turn, ActiveTurnSlot::Idle) {
                return Err(SessionError::Conflict);
            }
            let dispatch_scope = admitted.frame().scope.clone();
            let dispatch_id = session.next_dispatch_id();
            let instance_id = session.instance_id;
            session.turn = ActiveTurnSlot::PersistingIntent(TurnTracker::new(
                turn.clone(),
                dispatch_scope,
                dispatch_id,
            ));
            session.record_submission(&turn, SubmissionState::NotSent);
            (
                session.writer_owner.clone(),
                instance_id,
                dispatch_id,
                admitted,
            )
        };

        if let Err(err) = self
            .journal
            .append(&owner, JournalRecord::Intent(admitted.frame().clone()))
            .await
        {
            {
                let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
                if let Some(session) = guard.conversations.get_mut(&conv)
                    && session.instance_id == instance_id
                    && matches!(
                        &session.turn,
                        ActiveTurnSlot::PersistingIntent(t)
                            if t.dispatch_id == dispatch_id && t.turn == turn
                    )
                {
                    session.turn = ActiveTurnSlot::Idle;
                    session.record_submission(&turn, SubmissionState::NotSent);
                }
            }
            self.notify.notify_all();
            return Err(err);
        }

        let transition_ok = {
            let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
            let session = guard
                .conversations
                .get_mut(&conv)
                .ok_or(SessionError::Interrupted)?;
            let matches_pending = session.instance_id == instance_id
                && matches!(
                    &session.turn,
                    ActiveTurnSlot::PersistingIntent(t)
                        if t.dispatch_id == dispatch_id && t.turn == turn
                );
            if matches_pending && session.lifecycle == SessionLifecycle::Ready {
                if let ActiveTurnSlot::PersistingIntent(tracker) =
                    std::mem::replace(&mut session.turn, ActiveTurnSlot::Idle)
                {
                    session.turn = ActiveTurnSlot::Dispatching(tracker);
                    session.record_submission(&turn, SubmissionState::Unconfirmed);
                }
                true
            } else {
                if matches_pending {
                    session.turn = ActiveTurnSlot::Idle;
                }
                false
            }
        };
        if !transition_ok {
            self.notify.notify_all();
            return Err(SessionError::Interrupted);
        }

        self.dispatch_turn_after_intent(&conv, instance_id, dispatch_id, &turn, admitted)
            .await
    }

    async fn dispatch_turn_after_intent(
        &self,
        conv: &Conversation,
        instance_id: u64,
        dispatch_id: u64,
        turn: &TurnRef,
        admitted: AdmittedCommand,
    ) -> Result<(), SessionError> {
        match self.driver.dispatch(admitted).await {
            Ok(()) => {
                {
                    let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
                    if let Some(session) = guard.conversations.get_mut(conv)
                        && session.instance_id == instance_id
                        && session.is_live_writer()
                        && matches!(
                            &session.turn,
                            ActiveTurnSlot::Dispatching(t)
                                if t.dispatch_id == dispatch_id && t.turn == *turn
                        )
                        && let ActiveTurnSlot::Dispatching(tracker) =
                            std::mem::replace(&mut session.turn, ActiveTurnSlot::Idle)
                    {
                        session.turn = ActiveTurnSlot::AwaitingAck(tracker);
                    }
                }
                self.notify.notify_all();
                Ok(())
            }
            Err(err) => {
                if let Some(_event_guard) = self.acquire_event_write(conv).await? {
                    let pending_append = {
                        let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
                        let Some(session) = guard.conversations.get_mut(conv) else {
                            return Err(err);
                        };
                        let owns_unresolved_dispatch = session.instance_id == instance_id
                            && session.is_live_writer()
                            && matches!(
                                &session.turn,
                                ActiveTurnSlot::Dispatching(t)
                                    if t.dispatch_id == dispatch_id && t.turn == *turn
                            );
                        if !owns_unresolved_dispatch {
                            None
                        } else {
                            session.record_submission(turn, SubmissionState::Unconfirmed);
                            session.turn = ActiveTurnSlot::Idle;
                            session.queue_status = QueueStatus::Paused;
                            next_order(session.stream.next_sequence).ok().map(|seq| {
                                (session.writer_owner.clone(), session.scope.clone(), seq)
                            })
                        }
                    };
                    if let Some((cur_owner, cur_scope, seq)) = pending_append {
                        let frame = EventFrame {
                            protocol_version: ProtocolVersion,
                            scope: cur_scope.clone(),
                            sequence: EventOrder(seq),
                            event: SessionEvent::Turn {
                                turn: turn.clone(),
                                update: TurnUpdate::Delivery {
                                    state: Delivery::Unconfirmed,
                                },
                            },
                        };
                        if self
                            .journal
                            .append(&cur_owner, JournalRecord::Event(frame.clone()))
                            .await
                            .is_ok()
                            && let Ok(mut guard) = self.state.lock()
                            && let Some(session) = guard.conversations.get_mut(conv)
                            && session.instance_id == instance_id
                            && session.writer_owner == cur_owner
                            && session.scope == cur_scope
                        {
                            session.stream.push(frame);
                        }
                    }
                }
                self.notify.notify_all();
                Err(err)
            }
        }
    }

    async fn submit_queue(
        &self,
        command: CommandFrame,
        turn: TurnRef,
        text: String,
        attachments: Vec<machina_ipc_protocol::AttachmentId>,
    ) -> Result<(), SessionError> {
        let conv = Owner::from(&command.scope).conversation;
        let scope = command.scope.clone();
        let (owner, admitted) = {
            let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
            let session = guard
                .conversations
                .get_mut(&conv)
                .ok_or(SessionError::Stale)?;
            let admitted = session.admission().admit(command)?;
            if session
                .submission_state(&turn)
                .is_some_and(|s| s != SubmissionState::NotSent)
            {
                return Err(SessionError::Conflict);
            }
            if session.lifecycle != SessionLifecycle::Ready {
                return Err(SessionError::Stale);
            }
            if session.queue.len() >= self.config.max_queue_depth {
                return Err(SessionError::Conflict);
            }
            session.record_submission(&turn, SubmissionState::Queued);
            (session.writer_owner.clone(), admitted)
        };

        if let Err(err) = self
            .journal
            .append(&owner, JournalRecord::Intent(admitted.frame().clone()))
            .await
        {
            self.reset_submission_if_owner(&conv, &scope, &owner, &turn, SubmissionState::NotSent)?;
            return Err(err);
        }

        let Some(event_guard) = self.acquire_event_write(&conv).await? else {
            return Err(SessionError::Interrupted);
        };
        let seq = {
            let guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
            let session = guard
                .conversations
                .get(&conv)
                .ok_or(SessionError::Interrupted)?;
            if session.scope != scope || session.writer_owner != owner {
                return Err(SessionError::Stale);
            }
            next_order(session.stream.next_sequence)?
        };

        let queued_frame = EventFrame {
            protocol_version: ProtocolVersion,
            scope: scope.clone(),
            sequence: EventOrder(seq),
            event: SessionEvent::Turn {
                turn: turn.clone(),
                update: TurnUpdate::Delivery {
                    state: Delivery::Queued,
                },
            },
        };
        if let Err(err) = self
            .journal
            .append(&owner, JournalRecord::Event(queued_frame.clone()))
            .await
        {
            self.reset_submission_if_owner(&conv, &scope, &owner, &turn, SubmissionState::NotSent)?;
            return Err(err);
        }

        let promotion = {
            let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
            let session = guard
                .conversations
                .get_mut(&conv)
                .ok_or(SessionError::Interrupted)?;
            if session.scope != scope || session.writer_owner != owner {
                return Err(SessionError::Stale);
            }
            session.stream.push(queued_frame);
            session.queue.push_back(QueuedFollowUp {
                turn,
                text,
                attachments,
            });
            Self::prepare_next_promotion(session)
        };
        drop(event_guard);
        self.notify.notify_all();
        if let Some(item) = promotion {
            self.execute_promotion(&conv, item).await?;
        }
        Ok(())
    }

    fn reset_submission_if_owner(
        &self,
        conv: &Conversation,
        scope: &SessionScope,
        owner: &Owner,
        turn: &TurnRef,
        next_state: SubmissionState,
    ) -> Result<(), SessionError> {
        let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
        if let Some(session) = guard.conversations.get_mut(conv)
            && session.scope == *scope
            && session.writer_owner == *owner
        {
            session.record_submission(turn, next_state);
        }
        Ok(())
    }

    fn prepare_next_promotion(session: &mut ConversationState) -> Option<QueuedPromotion> {
        if session.lifecycle != SessionLifecycle::Ready
            || session.queue_status != QueueStatus::Active
            || !matches!(session.turn, ActiveTurnSlot::Idle)
            || session.pending_promotion.is_some()
        {
            return None;
        }
        let candidate = session.queue.front()?.clone();
        let frame = CommandFrame {
            protocol_version: ProtocolVersion,
            scope: session.scope.clone(),
            command: SessionCommand::Submit {
                turn: candidate.turn.clone(),
                mode: SendMode::Send,
                text: candidate.text,
                attachments: candidate.attachments,
            },
        };
        let Ok(admitted) = session.admission().admit(frame) else {
            session.queue_status = QueueStatus::Paused;
            return None;
        };
        let follow_up = session.queue.pop_front()?;
        let dispatch_scope = session.scope.clone();
        let dispatch_id = session.next_dispatch_id();
        let instance_id = session.instance_id;
        session.turn = ActiveTurnSlot::PersistingIntent(TurnTracker::new(
            follow_up.turn.clone(),
            dispatch_scope.clone(),
            dispatch_id,
        ));
        Some(QueuedPromotion {
            instance_id,
            dispatch_id,
            owner: session.writer_owner.clone(),
            admitted,
            follow_up,
        })
    }

    async fn execute_promotion(
        &self,
        conv: &Conversation,
        item: QueuedPromotion,
    ) -> Result<(), SessionError> {
        if let Err(err) = self
            .journal
            .append(
                &item.owner,
                JournalRecord::Intent(item.admitted.frame().clone()),
            )
            .await
        {
            {
                let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
                if let Some(session) = guard.conversations.get_mut(conv)
                    && session.instance_id == item.instance_id
                    && matches!(
                        &session.turn,
                        ActiveTurnSlot::PersistingIntent(t)
                            if t.dispatch_id == item.dispatch_id
                                && t.turn == item.follow_up.turn
                    )
                {
                    let turn = item.follow_up.turn.clone();
                    session.turn = ActiveTurnSlot::Idle;
                    session.queue.push_front(item.follow_up);
                    session.record_submission(&turn, SubmissionState::Queued);
                    session.queue_status = QueueStatus::Paused;
                }
            }
            self.notify.notify_all();
            return Err(err);
        }
        let transition_ok = {
            let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
            let Some(session) = guard.conversations.get_mut(conv) else {
                return Err(SessionError::Stale);
            };
            let matches_pending = session.instance_id == item.instance_id
                && matches!(
                    &session.turn,
                    ActiveTurnSlot::PersistingIntent(t)
                        if t.dispatch_id == item.dispatch_id
                            && t.turn == item.follow_up.turn
                );
            if matches_pending && session.lifecycle == SessionLifecycle::Ready {
                if let ActiveTurnSlot::PersistingIntent(tracker) =
                    std::mem::replace(&mut session.turn, ActiveTurnSlot::Idle)
                {
                    session.turn = ActiveTurnSlot::Dispatching(tracker);
                    session.record_submission(&item.follow_up.turn, SubmissionState::Unconfirmed);
                }
                true
            } else {
                if matches_pending {
                    session.turn = ActiveTurnSlot::Idle;
                }
                false
            }
        };
        if !transition_ok {
            self.notify.notify_all();
            return Err(SessionError::Stale);
        }
        self.dispatch_turn_after_intent(
            conv,
            item.instance_id,
            item.dispatch_id,
            &item.follow_up.turn,
            item.admitted,
        )
        .await
    }

    async fn submit_steer(&self, command: CommandFrame, turn: TurnRef) -> Result<(), SessionError> {
        let conv = Owner::from(&command.scope).conversation;
        let (owner, admitted) = {
            let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
            let session = guard
                .conversations
                .get_mut(&conv)
                .ok_or(SessionError::Stale)?;
            if session.lifecycle != SessionLifecycle::Ready {
                return Err(SessionError::Stale);
            }
            if !matches!(session.turn, ActiveTurnSlot::Running(_)) {
                return Err(SessionError::Stale);
            }
            let admitted = session.admission().admit(command)?;
            if session
                .submission_state(&turn)
                .is_some_and(|s| s != SubmissionState::NotSent)
            {
                return Err(SessionError::Conflict);
            }
            let steer_scope = admitted.frame().scope.clone();
            if let ActiveTurnSlot::Running(tracker) = &mut session.turn {
                if tracker.seen_submissions.contains_key(&turn.submission_id.0) {
                    return Err(SessionError::Conflict);
                }
                tracker
                    .seen_submissions
                    .insert(turn.submission_id.0.clone(), steer_scope);
            } else {
                return Err(SessionError::Stale);
            }
            session.record_submission(&turn, SubmissionState::Unconfirmed);
            (session.writer_owner.clone(), admitted)
        };
        let scope = admitted.frame().scope.clone();
        if let Err(err) = self
            .journal
            .append(&owner, JournalRecord::Intent(admitted.frame().clone()))
            .await
        {
            let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
            if let Some(session) = guard.conversations.get_mut(&conv)
                && session.scope == scope
                && session.writer_owner == owner
            {
                if let ActiveTurnSlot::Running(tracker) = &mut session.turn {
                    tracker.seen_submissions.remove(&turn.submission_id.0);
                }
                session.record_submission(&turn, SubmissionState::NotSent);
            }
            return Err(err);
        }
        {
            let guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
            let Some(session) = guard.conversations.get(&conv) else {
                return Err(SessionError::Stale);
            };
            if session.scope != scope
                || session.writer_owner != owner
                || session.lifecycle != SessionLifecycle::Ready
                || !matches!(
                    &session.turn,
                    ActiveTurnSlot::Running(t)
                        if t.turn.turn_id == turn.turn_id
                            && t.seen_submissions.contains_key(&turn.submission_id.0)
                )
            {
                return Err(SessionError::Stale);
            }
        }
        self.driver.dispatch(admitted).await
    }

    async fn submit_stop(&self, command: CommandFrame, turn: TurnRef) -> Result<(), SessionError> {
        let conv = Owner::from(&command.scope).conversation;
        let (owner, instance_id, cancel_id, admitted, rollback) = {
            let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
            let session = guard
                .conversations
                .get_mut(&conv)
                .ok_or(SessionError::Stale)?;
            if session.lifecycle != SessionLifecycle::Ready {
                return Err(SessionError::Stale);
            }
            if matches!(&session.turn, ActiveTurnSlot::Cancelling(c) if c.tracker.turn == turn) {
                return Err(SessionError::Conflict);
            }
            let admitted = session.admission().admit(command)?;
            let previous = session.turn.clone();
            let mut tracker = match &session.turn {
                ActiveTurnSlot::AwaitingAck(t) | ActiveTurnSlot::Running(t) => t.clone(),
                ActiveTurnSlot::Idle
                | ActiveTurnSlot::PersistingIntent(_)
                | ActiveTurnSlot::Dispatching(_)
                | ActiveTurnSlot::Cancelling(_) => return Err(SessionError::Stale),
            };
            if let Some(pending) = tracker.pending.take() {
                tracker.unsettled = Some(pending);
            }
            let deadline = self.clock.now().saturating_add(self.config.cancel_timeout);
            let stop_scope = admitted.frame().scope.clone();
            let cancel_id = session.next_cancel_id();
            let instance_id = session.instance_id;
            session.turn = ActiveTurnSlot::Cancelling(CancellingTracker {
                cancel_id,
                tracker,
                stop_scope,
                deadline,
            });
            (
                session.writer_owner.clone(),
                instance_id,
                cancel_id,
                admitted,
                previous,
            )
        };
        let scope = admitted.frame().scope.clone();
        if let Err(err) = self
            .journal
            .append(&owner, JournalRecord::Intent(admitted.frame().clone()))
            .await
        {
            let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
            if let Some(session) = guard.conversations.get_mut(&conv)
                && session.instance_id == instance_id
                && matches!(&session.turn, ActiveTurnSlot::Cancelling(c) if c.cancel_id == cancel_id)
            {
                session.turn = rollback;
            }
            return Err(err);
        }
        {
            let guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
            let Some(session) = guard.conversations.get(&conv) else {
                return Err(SessionError::Stale);
            };
            if session.instance_id != instance_id
                || session.scope != scope
                || session.writer_owner != owner
                || session.lifecycle != SessionLifecycle::Ready
                || !matches!(
                    &session.turn,
                    ActiveTurnSlot::Cancelling(c)
                        if c.cancel_id == cancel_id && c.tracker.turn == turn
                )
            {
                return Err(SessionError::Stale);
            }
        }
        if let Err(err) = self.driver.dispatch(admitted).await {
            let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
            if let Some(session) = guard.conversations.get_mut(&conv)
                && session.instance_id == instance_id
                && session.scope == scope
                && session.writer_owner == owner
            {
                session.queue_status = QueueStatus::Paused;
            }
            return Err(err);
        }
        Ok(())
    }

    async fn submit_reply(
        &self,
        command: CommandFrame,
        turn: TurnRef,
        is_input_blank: bool,
    ) -> Result<(), SessionError> {
        let conv = Owner::from(&command.scope).conversation;
        let scope = command.scope.clone();
        let (owner, admitted, taken) = {
            let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
            let session = guard
                .conversations
                .get_mut(&conv)
                .ok_or(SessionError::Stale)?;
            if session.lifecycle != SessionLifecycle::Ready
                || session.client_attachment != ClientAttachment::Attached
            {
                return Err(SessionError::Stale);
            }
            let admitted = session.admission().admit(command)?;
            if is_input_blank {
                return Err(SessionError::Invalid);
            }
            let taken = match &mut session.turn {
                ActiveTurnSlot::Running(tracker) => tracker.pending.take().inspect(|req| {
                    tracker.unsettled = Some(req.clone());
                }),
                ActiveTurnSlot::Idle
                | ActiveTurnSlot::PersistingIntent(_)
                | ActiveTurnSlot::Dispatching(_)
                | ActiveTurnSlot::AwaitingAck(_)
                | ActiveTurnSlot::Cancelling(_) => None,
            }
            .ok_or(SessionError::Stale)?;
            (session.writer_owner.clone(), admitted, taken)
        };
        if let Err(err) = self
            .journal
            .append(&owner, JournalRecord::Intent(admitted.frame().clone()))
            .await
        {
            let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
            if let Some(session) = guard.conversations.get_mut(&conv)
                && session.scope == scope
                && session.writer_owner == owner
                && session.lifecycle == SessionLifecycle::Ready
                && session.client_attachment == ClientAttachment::Attached
                && let ActiveTurnSlot::Running(tracker) = &mut session.turn
                && tracker.turn == turn
                && tracker.pending.is_none()
                && tracker
                    .unsettled
                    .as_ref()
                    .is_some_and(|req| req.request_id == taken.request_id)
            {
                tracker.unsettled = None;
                tracker.pending = Some(taken);
            }
            return Err(err);
        }
        {
            let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
            let Some(session) = guard.conversations.get_mut(&conv) else {
                return Err(SessionError::Stale);
            };
            let still_valid = session.scope == scope
                && session.writer_owner == owner
                && session.lifecycle == SessionLifecycle::Ready
                && session.client_attachment == ClientAttachment::Attached
                && matches!(
                    &session.turn,
                    ActiveTurnSlot::Running(tracker)
                        if tracker.turn == turn
                            && tracker.pending.is_none()
                            && tracker
                                .unsettled
                                .as_ref()
                                .is_some_and(|req| req.request_id == taken.request_id)
                );
            if !still_valid {
                return Err(SessionError::Stale);
            }
            if let ActiveTurnSlot::Running(tracker) = &mut session.turn {
                tracker.unsettled = None;
            }
        }
        // Ambiguous dispatch never restores a consumed approval or input request.
        self.driver.dispatch(admitted).await
    }

    async fn ingest_driver_event(
        &self,
        origin: SessionScope,
        event: SessionEvent,
    ) -> Result<(), SessionError> {
        let conv = Owner::from(&origin).conversation;
        {
            let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
            let Some(session) = guard.conversations.get_mut(&conv) else {
                return Ok(());
            };
            if !session.is_live_writer() {
                return Ok(());
            }
            session
                .uncommitted_driver_events
                .push_back(PendingDriverEvent { origin, event });
        }
        self.flush_uncommitted_driver_events(&conv, false).await
    }

    fn next_uncommitted_batch(
        &self,
        conv: &Conversation,
    ) -> Result<Option<EventBatch>, SessionError> {
        let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
        loop {
            let Some(session) = guard.conversations.get_mut(conv) else {
                return Ok(None);
            };
            if !session.is_live_writer() {
                session.uncommitted_driver_events.clear();
                return Ok(None);
            }
            let Some(pending) = session.uncommitted_driver_events.front() else {
                return Ok(None);
            };
            if !session.accepts_driver_origin(&pending.origin, &pending.event)
                || !should_accept_driver_event(session, &pending.event)
            {
                let _dropped = session.uncommitted_driver_events.pop_front();
                continue;
            }
            let frame_scope = session.scope.clone();
            let mut next_seq = session.stream.next_sequence;
            let mut out = Vec::new();
            if let Some(req) = Self::pending_to_settle(&session.turn, &pending.event) {
                let order = next_order(next_seq)?;
                next_seq = order.get();
                out.push(EventFrame {
                    protocol_version: ProtocolVersion,
                    scope: frame_scope.clone(),
                    sequence: EventOrder(order),
                    event: SessionEvent::Turn {
                        turn: req.turn,
                        update: match req.kind {
                            PendingRequestKind::Permission => TurnUpdate::PermissionResolved {
                                request_id: req.request_id,
                                decision: PermissionDecision::Dismiss,
                            },
                            PendingRequestKind::Input => TurnUpdate::InputResolved {
                                request_id: req.request_id,
                            },
                        },
                    },
                });
            }
            let order = next_order(next_seq)?;
            out.push(EventFrame {
                protocol_version: ProtocolVersion,
                scope: frame_scope.clone(),
                sequence: EventOrder(order),
                event: pending.event.clone(),
            });
            return Ok(Some(EventBatch {
                instance_id: session.instance_id,
                owner: session.writer_owner.clone(),
                frame_scope,
                frames: out,
            }));
        }
    }

    async fn flush_uncommitted_driver_events(
        &self,
        conv: &Conversation,
        return_err: bool,
    ) -> Result<(), SessionError> {
        let Some(_event_guard) = self.acquire_event_write(conv).await? else {
            return Ok(());
        };
        'outer: while let Some(EventBatch {
            instance_id,
            owner,
            frame_scope,
            frames,
        }) = self.next_uncommitted_batch(conv)?
        {
            let total = frames.len();
            for (idx, frame) in frames.into_iter().enumerate() {
                match self
                    .journal
                    .append(&owner, JournalRecord::Event(frame.clone()))
                    .await
                {
                    Ok(()) => {
                        let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
                        let Some(session) = guard.conversations.get_mut(conv) else {
                            return Ok(());
                        };
                        if session.instance_id != instance_id {
                            return Ok(());
                        }
                        Self::apply_committed_event(session, &frame.event);
                        let same_attempt =
                            session.scope == frame_scope && session.writer_owner == owner;
                        if same_attempt {
                            session.stream.push(frame);
                        }
                        if idx + 1 == total {
                            let _committed = session.uncommitted_driver_events.pop_front();
                            if session.pending_promotion.is_none() {
                                session.pending_promotion = Self::prepare_next_promotion(session);
                            }
                        } else if !same_attempt {
                            continue 'outer;
                        }
                    }
                    Err(err) => {
                        if self.record_flush_error(
                            conv,
                            instance_id,
                            &owner,
                            &frame_scope,
                            err,
                            return_err,
                        )? {
                            continue 'outer;
                        }
                        drop(_event_guard);
                        self.notify.notify_all();
                        return if return_err { Err(err) } else { Ok(()) };
                    }
                }
            }
        }
        drop(_event_guard);
        self.notify.notify_all();
        Ok(())
    }

    fn record_flush_error(
        &self,
        conv: &Conversation,
        instance_id: u64,
        owner: &Owner,
        frame_scope: &SessionScope,
        err: SessionError,
        return_err: bool,
    ) -> Result<bool, SessionError> {
        let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
        let Some(session) = guard.conversations.get_mut(conv) else {
            return Ok(false);
        };
        if session.instance_id != instance_id {
            return Ok(false);
        }
        let rotated = session.scope != *frame_scope || session.writer_owner != *owner;
        if err == SessionError::Stale && rotated {
            return Ok(true);
        }
        if !rotated {
            session.queue_status = QueueStatus::Paused;
            if !return_err {
                session.pending_error = Some(err);
            }
        }
        Ok(false)
    }

    async fn run_pending_promotion(
        &self,
        conv: &Conversation,
        scope: &SessionScope,
        instance_id: u64,
        item: QueuedPromotion,
    ) {
        if let Err(err) = self.execute_promotion(conv, item).await
            && let Ok(mut guard) = self.state.lock()
            && let Some(session) = guard.conversations.get_mut(conv)
            && session.instance_id == instance_id
            && session.scope == *scope
        {
            session.pending_error = Some(err);
        }
    }

    fn pending_to_settle(slot: &ActiveTurnSlot, event: &SessionEvent) -> Option<PendingRequest> {
        let SessionEvent::Turn { turn, update } = event else {
            return None;
        };
        if !matches!(
            update,
            TurnUpdate::Completed { .. } | TurnUpdate::Failed { .. }
        ) {
            return None;
        }
        let tracker = slot.tracker()?;
        if tracker.turn != *turn {
            return None;
        }
        tracker
            .pending
            .clone()
            .or_else(|| tracker.unsettled.clone())
    }

    fn apply_committed_event(session: &mut ConversationState, event: &SessionEvent) {
        match event {
            SessionEvent::Ready {
                capabilities,
                model,
            } => {
                session.effective_capabilities =
                    session.effective_capabilities.intersect(*capabilities);
                if let Some(selected) = model {
                    session.model = Some(selected.clone());
                }
                session.lifecycle = SessionLifecycle::Ready;
            }
            SessionEvent::Turn { turn, update } => {
                Self::apply_turn_event(session, turn, update);
            }
            SessionEvent::Error { error } => {
                session.queue_status = QueueStatus::Paused;
                match &session.turn {
                    ActiveTurnSlot::Idle | ActiveTurnSlot::PersistingIntent(_) => {}
                    ActiveTurnSlot::Dispatching(tracker) | ActiveTurnSlot::AwaitingAck(tracker) => {
                        let t = tracker.turn.clone();
                        session.record_submission(&t, SubmissionState::Unconfirmed);
                        session.turn = ActiveTurnSlot::Idle;
                    }
                    ActiveTurnSlot::Running(tracker) => {
                        let t = tracker.turn.clone();
                        session.record_submission(&t, SubmissionState::Failed(*error));
                        session.turn = ActiveTurnSlot::Idle;
                    }
                    ActiveTurnSlot::Cancelling(cancelling) => {
                        let t = cancelling.tracker.turn.clone();
                        session.record_submission(&t, SubmissionState::Failed(*error));
                        session.turn = ActiveTurnSlot::Idle;
                    }
                }
            }
        }
    }

    fn promote_awaiting_to_running(session: &mut ConversationState, turn: &TurnRef) {
        if matches!(&session.turn, ActiveTurnSlot::AwaitingAck(tracker) if tracker.turn == *turn)
            && let ActiveTurnSlot::AwaitingAck(tracker) =
                std::mem::replace(&mut session.turn, ActiveTurnSlot::Idle)
        {
            session.turn = ActiveTurnSlot::Running(tracker);
            session.record_submission(turn, SubmissionState::Acknowledged);
        } else if matches!(&session.turn, ActiveTurnSlot::Dispatching(tracker) if tracker.turn == *turn)
            && let ActiveTurnSlot::Dispatching(tracker) =
                std::mem::replace(&mut session.turn, ActiveTurnSlot::Idle)
        {
            session.turn = ActiveTurnSlot::Running(tracker);
            session.record_submission(turn, SubmissionState::Acknowledged);
        }
    }

    fn mark_progress_acknowledged(session: &mut ConversationState, turn: &TurnRef) {
        Self::promote_awaiting_to_running(session, turn);
        if session.submission_state(turn) == Some(SubmissionState::Unconfirmed) {
            session.record_submission(turn, SubmissionState::Acknowledged);
        }
    }

    fn apply_turn_event(session: &mut ConversationState, turn: &TurnRef, update: &TurnUpdate) {
        match update {
            TurnUpdate::Delivery { state } => match state {
                Delivery::Queued => session.record_submission(turn, SubmissionState::Queued),
                Delivery::Acknowledged => {
                    session.record_submission(turn, SubmissionState::Acknowledged);
                    Self::promote_awaiting_to_running(session, turn);
                }
                Delivery::NotSent => {
                    session.record_submission(turn, SubmissionState::NotSent);
                    if session.turn.active_turn_ref() == Some(turn) {
                        session.turn = ActiveTurnSlot::Idle;
                    }
                }
                Delivery::Unconfirmed => {
                    session.record_submission(turn, SubmissionState::Unconfirmed);
                }
            },
            TurnUpdate::PermissionRequested { request_id, .. } => {
                Self::mark_progress_acknowledged(session, turn);
                if let ActiveTurnSlot::Running(tracker) = &mut session.turn
                    && tracker.turn == *turn
                    && tracker.pending.is_none()
                {
                    tracker
                        .seen_requests
                        .insert(request_id.0.as_str().to_owned());
                    tracker.pending = Some(PendingRequest {
                        turn: turn.clone(),
                        request_id: request_id.clone(),
                        kind: PendingRequestKind::Permission,
                    });
                }
            }
            TurnUpdate::InputRequested { request_id, .. } => {
                Self::mark_progress_acknowledged(session, turn);
                if let ActiveTurnSlot::Running(tracker) = &mut session.turn
                    && tracker.turn == *turn
                    && tracker.pending.is_none()
                {
                    tracker
                        .seen_requests
                        .insert(request_id.0.as_str().to_owned());
                    tracker.pending = Some(PendingRequest {
                        turn: turn.clone(),
                        request_id: request_id.clone(),
                        kind: PendingRequestKind::Input,
                    });
                }
            }
            TurnUpdate::PermissionResolved { request_id, .. }
            | TurnUpdate::InputResolved { request_id } => {
                if let Some(tracker) = session.turn.tracker_mut() {
                    if tracker
                        .pending
                        .as_ref()
                        .is_some_and(|req| req.request_id == *request_id)
                    {
                        tracker.pending = None;
                    }
                    if tracker
                        .unsettled
                        .as_ref()
                        .is_some_and(|req| req.request_id == *request_id)
                    {
                        tracker.unsettled = None;
                    }
                }
            }
            TurnUpdate::Completed { reason } => {
                let is_active = session.turn.active_turn_ref() == Some(turn);
                if !is_active {
                    // Late completion for an already-closed or superseded turn.
                    return;
                }
                session.record_submission(turn, SubmissionState::Completed(*reason));
                session.turn = ActiveTurnSlot::Idle;
                if *reason != StopReason::EndTurn {
                    session.queue_status = QueueStatus::Paused;
                }
            }
            TurnUpdate::Failed { error } => {
                let is_active = session.turn.active_turn_ref() == Some(turn);
                if !is_active {
                    return;
                }
                if session.submission_state(turn) != Some(SubmissionState::NotSent) {
                    session.record_submission(turn, SubmissionState::Failed(*error));
                }
                session.turn = ActiveTurnSlot::Idle;
                session.queue_status = QueueStatus::Paused;
            }
            TurnUpdate::Text { .. }
            | TurnUpdate::Tool { .. }
            | TurnUpdate::Diff { .. }
            | TurnUpdate::Plan { .. }
            | TurnUpdate::Context { .. }
            | TurnUpdate::ChildWork { .. } => {
                Self::mark_progress_acknowledged(session, turn);
            }
        }
    }
}

impl<C, D, J, K> AgentCatalog for AgentSessionService<C, D, J, K>
where
    C: AgentCatalog,
    D: SessionDriver,
    J: SessionJournal,
    K: Clock,
{
    async fn discover(&self, query: CatalogQuery) -> Result<CatalogReply, SessionError> {
        if query.host != self.config.host {
            return Err(SessionError::Stale);
        }
        self.check_worktree(&query.worktree_id.0)?;
        let reply = self.catalog.discover(query.clone()).await?;
        if reply.query != query {
            return Err(SessionError::Stale);
        }
        let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
        guard
            .catalog_cache
            .insert(query.worktree_id.0, reply.entries.clone());
        Ok(reply)
    }
}

impl<C, D, J, K> HostChannel for AgentSessionService<C, D, J, K>
where
    C: AgentCatalog,
    D: SessionDriver,
    J: SessionJournal,
    K: Clock,
{
    fn owns_attachments(&self) -> bool {
        self.managed_host
    }

    async fn resume_attached(
        &self,
        previous: &SessionScope,
        command: CommandFrame,
    ) -> Result<(), SessionError> {
        if !self.managed_host
            || !matches!(command.command, SessionCommand::Resume { .. })
            || Owner::from(previous).conversation != Owner::from(&command.scope).conversation
        {
            return Err(SessionError::Stale);
        }
        self.prepare_command(&command).await?;
        self.submit_resume(command, Some(previous)).await
    }

    async fn detach(&self, scope: &SessionScope) {
        let conversation = Owner::from(scope).conversation;
        if self
            .session_snapshot(&conversation)
            .is_some_and(|s| s.scope == *scope)
        {
            let _report = self.disconnect_desktop(&conversation).await;
        }
    }

    async fn submit(&self, command: CommandFrame) -> Result<(), SessionError> {
        self.prepare_command(&command).await?;
        match command.command.clone() {
            SessionCommand::Start { model, .. } => self.submit_start(command, model).await,
            SessionCommand::Resume { .. } => self.submit_resume(command, None).await,
            SessionCommand::SelectModel { model } => self.submit_select_model(command, model).await,
            SessionCommand::SaveDraft { text } => self.submit_save_draft(command, text).await,
            SessionCommand::Submit {
                turn,
                mode,
                text,
                attachments,
            } => {
                self.submit_turn(command, turn, mode, text, attachments)
                    .await
            }
            SessionCommand::Stop { turn } => self.submit_stop(command, turn).await,
            SessionCommand::Permission { turn, .. } => {
                self.submit_reply(command, turn, false).await
            }
            SessionCommand::Input { turn, answer, .. } => {
                self.submit_reply(command, turn, answer.trim().is_empty())
                    .await
            }
        }
    }

    async fn next(&self, scope: &SessionScope, after: u32) -> Result<EventFrame, SessionError> {
        let conv = Owner::from(scope).conversation;
        loop {
            let _timed_out = self.check_timeouts().await?;
            let expected = next_order(after)?;
            let action = {
                let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
                let session = guard
                    .conversations
                    .get_mut(&conv)
                    .ok_or(SessionError::Stale)?;
                if &session.scope != scope {
                    return Err(SessionError::Stale);
                }
                if let Some(err) = session.pending_error.take() {
                    return Err(err);
                }
                if after < session.stream.delivered_cursor {
                    return Err(SessionError::Stale);
                }
                if after > session.stream.next_sequence {
                    return Err(SessionError::Interrupted);
                }
                if let Some(item) = session.pending_promotion.take() {
                    NextStep::RunPromotion {
                        instance_id: session.instance_id,
                        item: Box::new(item),
                    }
                } else if expected.get() <= session.stream.next_sequence {
                    let frame = session
                        .stream
                        .find(expected.get())
                        .cloned()
                        .ok_or(SessionError::Interrupted)?;
                    session.stream.delivered_cursor = expected.get();
                    return Ok(frame);
                } else if !session.uncommitted_driver_events.is_empty() {
                    NextStep::FlushUncommitted
                } else if matches!(
                    session.lifecycle,
                    SessionLifecycle::Disconnected | SessionLifecycle::Closed
                ) {
                    return Err(SessionError::Interrupted);
                } else if self.managed_host || guard.pumping {
                    NextStep::Wait(self.notify.version())
                } else {
                    guard.pumping = true;
                    NextStep::Pump
                }
            };

            match action {
                NextStep::RunPromotion { instance_id, item } => {
                    self.run_pending_promotion(&conv, scope, instance_id, *item)
                        .await;
                    continue;
                }
                NextStep::FlushUncommitted => {
                    self.flush_uncommitted_driver_events(&conv, true).await?;
                    continue;
                }
                NextStep::Wait(seen) => {
                    let _next_ver = self.notify.wait_since(seen).await;
                    continue;
                }
                NextStep::Pump => {}
            }
            let pump_guard = PumpGuard {
                state: &self.state,
                notify: &self.notify,
            };
            let driver_result = self.driver.next_event().await;
            match driver_result {
                Ok((origin, event)) => self.ingest_driver_event(origin, event).await?,
                Err(err) => {
                    drop(pump_guard);
                    if err == SessionError::Interrupted {
                        let _report = self.disconnect_session(&conv).await;
                    }
                    return Err(err);
                }
            }
            drop(pump_guard);
        }
    }

    async fn snapshot(&self, scope: &SessionScope) -> Result<HostSessionSnapshot, SessionError> {
        self.check_host(scope)?;
        self.check_worktree(&scope.worktree_id.0)?;
        let conv = Owner::from(scope).conversation;
        let guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
        let session = guard.conversations.get(&conv).ok_or(SessionError::Stale)?;
        if &session.scope != scope || !session.is_live_writer() {
            return Err(SessionError::Stale);
        }
        if let Some(err) = session.pending_error {
            return Err(err);
        }
        let active_turn = match &session.turn {
            ActiveTurnSlot::Idle
            | ActiveTurnSlot::PersistingIntent(_)
            | ActiveTurnSlot::Dispatching(_) => None,
            ActiveTurnSlot::AwaitingAck(t) => Some(ActiveTurnSnapshot {
                turn: t.turn.clone(),
                state: ActiveTurnState::AwaitingAck,
            }),
            ActiveTurnSlot::Running(t) => Some(ActiveTurnSnapshot {
                turn: t.turn.clone(),
                state: ActiveTurnState::Running,
            }),
            ActiveTurnSlot::Cancelling(c) => Some(ActiveTurnSnapshot {
                turn: c.tracker.turn.clone(),
                state: ActiveTurnState::Cancelling,
            }),
        };
        Ok(HostSessionSnapshot {
            protocol_version: ProtocolVersion,
            scope: session.scope.clone(),
            sequence: session.stream.next_sequence,
            capabilities: session.effective_capabilities,
            model: session.model.clone(),
            active_turn,
        })
    }
}

enum NextStep {
    RunPromotion {
        instance_id: u64,
        item: Box<QueuedPromotion>,
    },
    FlushUncommitted,
    Wait(u64),
    Pump,
}

fn matches_expired_cancel(
    session: &ConversationState,
    candidate: &ExpiredCancel,
    now: Duration,
) -> bool {
    session.instance_id == candidate.instance_id
        && session.writer_owner == candidate.owner
        && session.scope == candidate.scope
        && matches!(
            &session.turn,
            ActiveTurnSlot::Cancelling(c)
                if c.cancel_id == candidate.cancel_id
                    && c.tracker.turn == candidate.turn
                    && c.deadline == candidate.deadline
                    && now >= c.deadline
        )
}

fn build_timeout_frames(
    scope: &SessionScope,
    mut seq: u32,
    turn: &TurnRef,
    unsettled: Option<PendingRequest>,
) -> (Vec<EventFrame>, Vec<RequestId>) {
    let mut expired_requests = Vec::new();
    let mut frames = Vec::new();
    if let Some(req) = unsettled {
        expired_requests.push(req.request_id.clone());
        if let Ok(order) = next_order(seq) {
            seq = order.get();
            let update = match req.kind {
                PendingRequestKind::Permission => TurnUpdate::PermissionResolved {
                    request_id: req.request_id,
                    decision: PermissionDecision::Dismiss,
                },
                PendingRequestKind::Input => TurnUpdate::InputResolved {
                    request_id: req.request_id,
                },
            };
            frames.push(EventFrame {
                protocol_version: ProtocolVersion,
                scope: scope.clone(),
                sequence: EventOrder(order),
                event: SessionEvent::Turn {
                    turn: req.turn,
                    update,
                },
            });
        }
    }
    if let Ok(order) = next_order(seq) {
        frames.push(EventFrame {
            protocol_version: ProtocolVersion,
            scope: scope.clone(),
            sequence: EventOrder(order),
            event: SessionEvent::Turn {
                turn: turn.clone(),
                update: TurnUpdate::Failed {
                    error: SessionError::Timeout,
                },
            },
        });
    }
    (frames, expired_requests)
}

fn should_accept_driver_event(session: &ConversationState, event: &SessionEvent) -> bool {
    match event {
        SessionEvent::Ready { .. } => {
            matches!(
                session.lifecycle,
                SessionLifecycle::Starting | SessionLifecycle::Resuming
            )
        }
        SessionEvent::Error { .. } => session.is_live_writer(),
        SessionEvent::Turn { turn, update } => {
            let Some(tracker) = session.turn.tracker() else {
                return false;
            };
            if tracker.expected_origin_for(turn).is_none() {
                return false;
            }
            match update {
                TurnUpdate::PermissionRequested { request_id, .. } => {
                    session.effective_capabilities.permissions
                        && !matches!(session.turn, ActiveTurnSlot::Cancelling(_))
                        && tracker.pending.is_none()
                        && tracker.unsettled.is_none()
                        && !tracker.is_request_retired(request_id)
                }
                TurnUpdate::InputRequested { request_id, .. } => {
                    session.effective_capabilities.input
                        && !matches!(session.turn, ActiveTurnSlot::Cancelling(_))
                        && tracker.pending.is_none()
                        && tracker.unsettled.is_none()
                        && !tracker.is_request_retired(request_id)
                }
                TurnUpdate::PermissionResolved { request_id, .. }
                | TurnUpdate::InputResolved { request_id } => {
                    !tracker.expired_requests.contains(request_id.0.as_str())
                }
                TurnUpdate::Delivery { .. }
                | TurnUpdate::Text { .. }
                | TurnUpdate::Tool { .. }
                | TurnUpdate::Diff { .. }
                | TurnUpdate::Plan { .. }
                | TurnUpdate::Context { .. }
                | TurnUpdate::ChildWork { .. }
                | TurnUpdate::Completed { .. }
                | TurnUpdate::Failed { .. } => true,
            }
        }
    }
}

fn next_order(after: u32) -> Result<NonZeroU32, SessionError> {
    after
        .checked_add(1)
        .and_then(NonZeroU32::new)
        .ok_or(SessionError::Invalid)
}
