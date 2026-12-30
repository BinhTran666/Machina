//! Execution-host session supervisor implementing `AgentCatalog` and
//! `HostChannel` over injected catalog, driver, journal, and clock ports.

use super::{
    AdmittedCommand, Clock, SystemClock,
    notify::Signal,
    recovery::{
        ReconciliationEvidence, RecoveredConversation, RecoveredTurnOutcome, recover_conversation,
    },
    state::{
        ActiveTurnSlot, CancellingTracker, ClientAttachment, ConversationState, PendingRequest,
        PendingRequestKind, QueueStatus, QueuedFollowUp, SessionLifecycle, SessionSnapshot,
        SubmissionState, TurnTracker, validate_catalog_entry, validate_model_selection,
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
    Capabilities, CatalogEntry, CatalogQuery, CatalogReply, CommandFrame, Delivery, EventFrame,
    EventOrder, ExecutionHost, ModelSelection, PermissionDecision, ProtocolVersion, RequestId,
    SendMode, SessionCommand, SessionError, SessionEvent, SessionScope, StopReason, TurnRef,
    TurnUpdate,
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

struct QueuedPromotion {
    owner: Owner,
    scope: SessionScope,
    admitted: AdmittedCommand,
    follow_up: QueuedFollowUp,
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
        self.check_host(&new_scope)?;
        self.check_worktree(&new_scope.worktree_id.0)?;
        let conv = Owner::from(&new_scope).conversation;
        let new_owner = Owner::from(&new_scope);
        let old_owner = {
            let guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
            let session = guard.conversations.get(&conv).ok_or(SessionError::Stale)?;
            if !session.is_live_writer() {
                return Err(SessionError::Stale);
            }
            if session.scope.attempt_id == new_scope.attempt_id {
                return Err(SessionError::Conflict);
            }
            session.writer_owner.clone()
        };
        self.journal.release(&old_owner).await?;
        if let Err(err) = self.journal.claim(&new_owner).await {
            let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
            if let Some(session) = guard.conversations.get_mut(&conv)
                && session.writer_owner == old_owner
            {
                session.lifecycle = SessionLifecycle::Disconnected;
                session.queue_status = QueueStatus::Paused;
            }
            return Err(err);
        }
        let reattached = {
            let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
            let Some(session) = guard.conversations.get_mut(&conv) else {
                return Err(SessionError::Stale);
            };
            if !session.is_live_writer() || session.writer_owner != old_owner {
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
                session.client_attachment = ClientAttachment::Attached;
                session.stream.reset_for_new_attempt();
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
        let records = self.read_all_records(&conv).await?;
        let recovered = recover_conversation(&conv, &records);
        self.notify.notify_all();
        Ok(DesktopReattachReport {
            scope: new_scope,
            draft,
            active_turn,
            expired_requests,
            history: recovered.history,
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
            owner,
            scope.clone(),
            entry,
            effective,
            recovered.model.clone(),
            self.config.max_live_buffer,
            SessionLifecycle::Recovered,
        );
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
        let expired: Vec<(
            Conversation,
            Owner,
            SessionScope,
            u32,
            TurnRef,
            Option<PendingRequest>,
        )> = {
            let guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
            guard
                .conversations
                .iter()
                .filter_map(|(conv, session)| match &session.turn {
                    ActiveTurnSlot::Cancelling(cancelling) if now >= cancelling.deadline => Some((
                        conv.clone(),
                        session.writer_owner.clone(),
                        session.scope.clone(),
                        session.stream.next_sequence,
                        cancelling.tracker.turn.clone(),
                        cancelling.tracker.unsettled.clone(),
                    )),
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
        for (conv, owner, scope, _seq, turn, unsettled) in expired {
            let Some(_event_guard) = self.acquire_event_write(&conv).await? else {
                continue;
            };
            let fresh_seq = {
                let guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
                match guard.conversations.get(&conv) {
                    Some(session)
                        if session.scope == scope
                            && matches!(session.turn, ActiveTurnSlot::Cancelling(_)) =>
                    {
                        session.stream.next_sequence
                    }
                    Some(_) | None => continue,
                }
            };
            let (frames, expired_requests) =
                build_timeout_frames(&scope, fresh_seq, &turn, unsettled);
            for frame in &frames {
                if self
                    .journal
                    .append(&owner, JournalRecord::Event(frame.clone()))
                    .await
                    .is_err()
                {
                    break;
                }
            }
            {
                let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
                if let Some(session) = guard.conversations.get_mut(&conv)
                    && session.scope == scope
                    && matches!(session.turn, ActiveTurnSlot::Cancelling(_))
                {
                    for frame in frames {
                        session.stream.push(frame);
                    }
                    session
                        .record_submission(&turn, SubmissionState::Failed(SessionError::Timeout));
                    session.turn = ActiveTurnSlot::Idle;
                    session.queue_status = QueueStatus::Paused;
                    session.lifecycle = SessionLifecycle::Disconnected;
                }
            }
            if self.journal.release(&owner).await.is_err() {
                // Keep session retired and report timeout action.
            }
            actions.push(TimeoutAction {
                conversation: conv,
                turn,
                expired_requests,
            });
        }
        if !actions.is_empty() {
            self.notify.notify_all();
        }
        Ok(actions)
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
        let session = ConversationState::new(
            owner.clone(),
            scope,
            entry,
            effective,
            model,
            self.config.max_live_buffer,
            SessionLifecycle::Starting,
        );
        {
            let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
            guard.conversations.insert(conv.clone(), session);
        }
        claim_guard.disarm();
        if let Err(err) = self.driver.dispatch(admitted).await {
            {
                let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
                if let Some(existing) = guard.conversations.get_mut(&conv) {
                    existing.lifecycle = SessionLifecycle::Disconnected;
                }
            }
            if self.journal.release(&owner).await.is_err() {
                // Preserve driver dispatch error.
            }
            return Err(err);
        }
        Ok(())
    }

    async fn submit_resume(&self, command: CommandFrame) -> Result<(), SessionError> {
        self.check_worktree(&command.scope.worktree_id.0)?;
        let conv = Owner::from(&command.scope).conversation;
        let detached_live = self.state.lock().ok().and_then(|guard| {
            guard.conversations.get(&conv).and_then(|session| {
                (session.is_live_writer()
                    && session.client_attachment == ClientAttachment::Detached)
                    .then_some(session.effective_capabilities)
            })
        });
        if let Some(effective) = detached_live {
            let scope = command.scope.clone();
            let admission = super::Admission {
                scope: &scope,
                effective,
                active: None,
                pending: None,
            };
            let _checked = admission.admit(command)?;
            let _report = self.reattach_desktop(scope).await?;
            return Ok(());
        }

        let existing_recovered = self.state.lock().ok().and_then(|guard| {
            guard.conversations.get(&conv).and_then(|session| {
                (session.lifecycle == SessionLifecycle::Recovered && session.scope == command.scope)
                    .then_some(())
            })
        });
        let recovered = if existing_recovered.is_some() {
            None
        } else {
            Some(self.recover_session(command.scope.clone()).await?)
        };
        let admission_result = {
            let guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
            let session = guard.conversations.get(&conv).ok_or(SessionError::Stale)?;
            let owner = session.writer_owner.clone();
            let admitted = session.admission().admit(command);
            (owner, admitted)
        };
        let (owner, admitted) = match admission_result {
            (owner, Ok(admitted)) => (owner, admitted),
            (owner, Err(err)) => {
                {
                    let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
                    if let Some(session) = guard.conversations.get_mut(&conv) {
                        session.lifecycle = SessionLifecycle::Disconnected;
                    }
                }
                if self.journal.release(&owner).await.is_err() {
                    // Preserve primary admission error.
                }
                return Err(err);
            }
        };
        if let Err(err) = self
            .journal
            .append(&owner, JournalRecord::Intent(admitted.frame().clone()))
            .await
        {
            if self.journal.release(&owner).await.is_err() {
                // Preserve primary journal error.
            }
            let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
            if let Some(session) = guard.conversations.get_mut(&conv) {
                session.lifecycle = SessionLifecycle::Disconnected;
            }
            return Err(err);
        }
        {
            let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
            if let Some(session) = guard.conversations.get_mut(&conv) {
                session.lifecycle = SessionLifecycle::Resuming;
            }
        }
        if let Err(err) = self.driver.dispatch(admitted).await {
            {
                let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
                if let Some(session) = guard.conversations.get_mut(&conv) {
                    session.lifecycle = SessionLifecycle::Disconnected;
                }
            }
            if self.journal.release(&owner).await.is_err() {
                // Preserve driver dispatch error.
            }
            return Err(err);
        }
        drop(recovered);
        Ok(())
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
        let (owner, admitted) = {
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
            session.turn =
                ActiveTurnSlot::PersistingIntent(TurnTracker::new(turn.clone(), dispatch_scope));
            session.record_submission(&turn, SubmissionState::NotSent);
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
                && matches!(session.turn, ActiveTurnSlot::PersistingIntent(_))
                && session.turn.active_turn_ref() == Some(&turn)
            {
                session.turn = ActiveTurnSlot::Idle;
                session.record_submission(&turn, SubmissionState::NotSent);
            }
            return Err(err);
        }

        {
            let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
            let session = guard
                .conversations
                .get_mut(&conv)
                .ok_or(SessionError::Interrupted)?;
            if session.lifecycle != SessionLifecycle::Ready
                || session.scope != scope
                || session.writer_owner != owner
            {
                return Err(SessionError::Interrupted);
            }
            session.turn =
                ActiveTurnSlot::Dispatching(TurnTracker::new(turn.clone(), scope.clone()));
            session.record_submission(&turn, SubmissionState::Unconfirmed);
        }

        self.dispatch_turn_after_intent(&conv, &owner, &scope, &turn, admitted)
            .await
    }

    async fn dispatch_turn_after_intent(
        &self,
        conv: &Conversation,
        owner: &Owner,
        scope: &SessionScope,
        turn: &TurnRef,
        admitted: AdmittedCommand,
    ) -> Result<(), SessionError> {
        match self.driver.dispatch(admitted).await {
            Ok(()) => {
                let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
                if let Some(session) = guard.conversations.get_mut(conv)
                    && session.scope == *scope
                    && session.writer_owner == *owner
                    && matches!(session.turn, ActiveTurnSlot::Dispatching(_))
                    && session.turn.active_turn_ref() == Some(turn)
                {
                    session.turn =
                        ActiveTurnSlot::AwaitingAck(TurnTracker::new(turn.clone(), scope.clone()));
                }
                drop(guard);
                self.notify.notify_all();
                Ok(())
            }
            Err(err) => {
                {
                    let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
                    if let Some(session) = guard.conversations.get_mut(conv)
                        && session.scope == *scope
                        && session.writer_owner == *owner
                    {
                        session.record_submission(turn, SubmissionState::Unconfirmed);
                        if session.turn.active_turn_ref() == Some(turn) {
                            session.turn = ActiveTurnSlot::Idle;
                        }
                        session.queue_status = QueueStatus::Paused;
                    }
                }
                if let Some(_event_guard) = self.acquire_event_write(conv).await? {
                    let next_seq = {
                        let guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
                        guard
                            .conversations
                            .get(conv)
                            .filter(|session| {
                                &session.scope == scope && &session.writer_owner == owner
                            })
                            .and_then(|session| next_order(session.stream.next_sequence).ok())
                    };
                    if let Some(seq) = next_seq {
                        let frame = EventFrame {
                            protocol_version: ProtocolVersion,
                            scope: scope.clone(),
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
                            .append(owner, JournalRecord::Event(frame.clone()))
                            .await
                            .is_ok()
                            && let Ok(mut guard) = self.state.lock()
                            && let Some(session) = guard.conversations.get_mut(conv)
                            && &session.scope == scope
                            && &session.writer_owner == owner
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

        let Some(_event_guard) = self.acquire_event_write(&conv).await? else {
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
        session.turn = ActiveTurnSlot::PersistingIntent(TurnTracker::new(
            follow_up.turn.clone(),
            dispatch_scope.clone(),
        ));
        Some(QueuedPromotion {
            owner: session.writer_owner.clone(),
            scope: dispatch_scope,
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
            let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
            if let Some(session) = guard.conversations.get_mut(conv)
                && session.scope == item.scope
                && session.writer_owner == item.owner
                && matches!(session.turn, ActiveTurnSlot::PersistingIntent(_))
                && session.turn.active_turn_ref() == Some(&item.follow_up.turn)
            {
                let turn = item.follow_up.turn.clone();
                session.turn = ActiveTurnSlot::Idle;
                session.queue.push_front(item.follow_up);
                session.record_submission(&turn, SubmissionState::Queued);
                session.queue_status = QueueStatus::Paused;
            }
            return Err(err);
        }
        {
            let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
            let Some(session) = guard.conversations.get_mut(conv) else {
                return Err(SessionError::Stale);
            };
            if session.scope != item.scope
                || session.writer_owner != item.owner
                || session.lifecycle != SessionLifecycle::Ready
            {
                return Err(SessionError::Stale);
            }
            session.turn = ActiveTurnSlot::Dispatching(TurnTracker::new(
                item.follow_up.turn.clone(),
                item.scope.clone(),
            ));
            session.record_submission(&item.follow_up.turn, SubmissionState::Unconfirmed);
        }
        self.dispatch_turn_after_intent(
            conv,
            &item.owner,
            &item.scope,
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
        let (owner, admitted, rollback) = {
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
            session.turn = ActiveTurnSlot::Cancelling(CancellingTracker {
                tracker,
                stop_scope,
                deadline,
            });
            (session.writer_owner.clone(), admitted, previous)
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
                && matches!(session.turn, ActiveTurnSlot::Cancelling(_))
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
            if session.scope != scope
                || session.writer_owner != owner
                || session.lifecycle != SessionLifecycle::Ready
                || !matches!(&session.turn, ActiveTurnSlot::Cancelling(c) if c.tracker.turn == turn)
            {
                return Err(SessionError::Stale);
            }
        }
        if let Err(err) = self.driver.dispatch(admitted).await {
            let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
            if let Some(session) = guard.conversations.get_mut(&conv)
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
        let event_guard = self.acquire_event_write(&conv).await?;
        let Some(event_guard) = event_guard else {
            return Ok(());
        };
        let (owner, frame_scope, frames) = {
            let guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
            let Some(session) = guard.conversations.get(&conv) else {
                return Ok(());
            };
            if !session.is_live_writer()
                || !session.accepts_driver_origin(&origin, &event)
                || !should_accept_driver_event(session, &event)
            {
                return Ok(());
            }
            let frame_scope = session.scope.clone();
            let mut next_seq = session.stream.next_sequence;
            let mut out = Vec::new();
            let needs_settlement = Self::pending_to_settle(&session.turn, &event);
            if let Some(req) = needs_settlement {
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
                event,
            });
            (session.writer_owner.clone(), frame_scope, out)
        };

        for frame in &frames {
            if let Err(err) = self
                .journal
                .append(&owner, JournalRecord::Event(frame.clone()))
                .await
            {
                let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
                if let Some(session) = guard.conversations.get_mut(&conv)
                    && session.scope == frame_scope
                    && session.writer_owner == owner
                {
                    session.pending_error = Some(err);
                    session.queue_status = QueueStatus::Paused;
                }
                return Ok(());
            }
        }

        let promotion = {
            let mut guard = self.state.lock().map_err(|_| SessionError::Unavailable)?;
            let Some(session) = guard.conversations.get_mut(&conv) else {
                return Ok(());
            };
            if session.scope != frame_scope || session.writer_owner != owner {
                return Ok(());
            }
            for frame in frames {
                Self::apply_committed_event(session, &frame.event);
                session.stream.push(frame);
            }
            Self::prepare_next_promotion(session)
        };
        drop(event_guard);
        if let Some(item) = promotion
            && let Err(err) = self.execute_promotion(&conv, item).await
            && let Ok(mut guard) = self.state.lock()
            && let Some(session) = guard.conversations.get_mut(&conv)
            && session.scope == frame_scope
            && session.writer_owner == owner
        {
            session.pending_error = Some(err);
        }
        Ok(())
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
    async fn submit(&self, command: CommandFrame) -> Result<(), SessionError> {
        let _timed_out = self.check_timeouts().await?;
        self.check_host(&command.scope)?;
        match command.command.clone() {
            SessionCommand::Start { model, .. } => self.submit_start(command, model).await,
            SessionCommand::Resume { .. } => self.submit_resume(command).await,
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
                if expected.get() <= session.stream.next_sequence {
                    let frame = session
                        .stream
                        .find(expected.get())
                        .cloned()
                        .ok_or(SessionError::Interrupted)?;
                    session.stream.delivered_cursor = expected.get();
                    return Ok(frame);
                }
                if matches!(
                    session.lifecycle,
                    SessionLifecycle::Disconnected | SessionLifecycle::Closed
                ) {
                    return Err(SessionError::Interrupted);
                }
                if guard.pumping {
                    Some(self.notify.version())
                } else {
                    guard.pumping = true;
                    None
                }
            };

            if let Some(seen) = action {
                let _next_ver = self.notify.wait_since(seen).await;
                continue;
            }
            let _pump_guard = PumpGuard {
                state: &self.state,
                notify: &self.notify,
            };
            match self.driver.next_event().await {
                Ok((origin, event)) => self.ingest_driver_event(origin, event).await?,
                Err(err) => {
                    if err == SessionError::Interrupted {
                        let _report = self.disconnect_session(&conv).await;
                    }
                    return Err(err);
                }
            }
        }
    }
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
