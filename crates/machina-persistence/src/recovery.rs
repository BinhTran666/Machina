//! Pure crash-recovery projection over ordered durable records.
//! Historical replay never restores an actionable approval or prompt.

use crate::model::{
    Capabilities, DeliveryState, FailureCode, JournalEvent, JournalIntent, JournalOffset,
    ModelSelection, PermissionDecision, RecordPayload, SendMode, StopReason, StoredRecord,
    ToolStatus, TurnUpdate,
};
use machina_domain::session::{
    AttachmentId, AttemptId, Conversation, EventOrder, RequestId, SubmissionId, ToolCallId, Turn,
};
use std::{
    collections::{HashMap, hash_map::Entry},
    fmt,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ContextUsage {
    pub used: u32,
    pub limit: u32,
}

#[derive(Clone, PartialEq, Eq)]
pub struct RecoveredDiff {
    pub path: String,
    pub patch: String,
}

impl fmt::Debug for RecoveredDiff {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RecoveredDiff")
            .field("patch_bytes", &self.patch.len())
            .finish()
    }
}

#[derive(Clone, PartialEq, Eq)]
pub struct RecoveredTool {
    pub tool_call_id: ToolCallId,
    pub title: String,
    pub status: ToolStatus,
    pub output: String,
    pub diffs: Vec<RecoveredDiff>,
}

impl fmt::Debug for RecoveredTool {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RecoveredTool")
            .field("tool_call_id", &self.tool_call_id)
            .field("status", &self.status)
            .field("output_bytes", &self.output.len())
            .field("diff_count", &self.diffs.len())
            .finish()
    }
}

#[derive(Clone, PartialEq, Eq)]
pub struct RecoveredChildWork {
    pub task_id: ToolCallId,
    pub title: String,
    pub status: ToolStatus,
}

impl fmt::Debug for RecoveredChildWork {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RecoveredChildWork")
            .field("task_id", &self.task_id)
            .field("status", &self.status)
            .finish()
    }
}

#[derive(Clone, PartialEq, Eq)]
pub enum RequestKind {
    Permission {
        tool_call_id: ToolCallId,
        action: String,
        target: String,
    },
    Input {
        prompt: String,
        choices: Vec<String>,
    },
}

impl fmt::Debug for RequestKind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Permission {
                tool_call_id,
                action: _,
                target: _,
            } => f
                .debug_struct("Permission")
                .field("tool_call_id", tool_call_id)
                .finish(),
            Self::Input { prompt: _, choices } => f
                .debug_struct("Input")
                .field("choice_count", &choices.len())
                .finish(),
        }
    }
}

/// Non-actionable historical state for a permission or input request.
#[derive(Clone, PartialEq, Eq)]
pub enum RequestResolution {
    ResolvedPermission { decision: PermissionDecision },
    ResolvedInput { answer: Option<String> },
    UnconfirmedPermission { decision: PermissionDecision },
    UnconfirmedInput { answer: String },
    Expired,
}

impl fmt::Debug for RequestResolution {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::ResolvedPermission { decision } => f
                .debug_struct("ResolvedPermission")
                .field("decision", decision)
                .finish(),
            Self::ResolvedInput { answer } => f
                .debug_struct("ResolvedInput")
                .field("has_answer", &answer.is_some())
                .finish(),
            Self::UnconfirmedPermission { decision } => f
                .debug_struct("UnconfirmedPermission")
                .field("decision", decision)
                .finish(),
            Self::UnconfirmedInput { answer } => f
                .debug_struct("UnconfirmedInput")
                .field("answer_bytes", &answer.len())
                .finish(),
            Self::Expired => f.write_str("Expired"),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RecoveredRequest {
    pub request_id: RequestId,
    pub attempt: AttemptId,
    pub kind: RequestKind,
    pub resolution: RequestResolution,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TurnOutcome {
    Incomplete,
    Completed(StopReason),
    Failed(FailureCode),
}

#[derive(Clone, PartialEq, Eq)]
pub struct RecoveredSubmission {
    pub turn: Turn,
    pub attempt: AttemptId,
    pub intent_offset: JournalOffset,
    pub mode: SendMode,
    pub text: String,
    pub attachments: Vec<AttachmentId>,
    pub delivery: DeliveryState,
    pub text_output: String,
    pub tools: Vec<RecoveredTool>,
    pub plan: Vec<String>,
    pub context: Option<ContextUsage>,
    pub child_work: Vec<RecoveredChildWork>,
    pub requests: Vec<RecoveredRequest>,
    pub outcome: TurnOutcome,
}

impl fmt::Debug for RecoveredSubmission {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RecoveredSubmission")
            .field("turn", &self.turn)
            .field("attempt", &self.attempt)
            .field("intent_offset", &self.intent_offset)
            .field("mode", &self.mode)
            .field("text_bytes", &self.text.len())
            .field("attachment_count", &self.attachments.len())
            .field("delivery", &self.delivery)
            .field("output_bytes", &self.text_output.len())
            .field("tool_count", &self.tools.len())
            .field("plan_steps", &self.plan.len())
            .field("context", &self.context)
            .field("child_work_count", &self.child_work.len())
            .field("request_count", &self.requests.len())
            .field("outcome", &self.outcome)
            .finish()
    }
}

#[derive(Clone, PartialEq, Eq)]
pub struct RecoveredConversation {
    pub conversation: Conversation,
    pub model: Option<ModelSelection>,
    pub capabilities: Capabilities,
    pub draft: String,
    pub submissions: Vec<RecoveredSubmission>,
    pub session_errors: Vec<FailureCode>,
    pub last_offset: JournalOffset,
    pub last_attempt: Option<AttemptId>,
    pub last_event_sequence: Option<EventOrder>,
}

impl RecoveredConversation {
    pub fn unconfirmed_submissions(&self) -> Vec<&RecoveredSubmission> {
        self.submissions
            .iter()
            .filter(|sub| sub.delivery == DeliveryState::Unconfirmed)
            .collect()
    }

    pub fn queued_submissions(&self) -> Vec<&RecoveredSubmission> {
        self.submissions
            .iter()
            .filter(|sub| sub.delivery == DeliveryState::Queued)
            .collect()
    }

    /// Historical replay never restores an actionable permission or input prompt.
    pub fn has_actionable_pending(&self) -> bool {
        false
    }
}

impl fmt::Debug for RecoveredConversation {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RecoveredConversation")
            .field("conversation", &self.conversation)
            .field("model", &self.model)
            .field("capabilities", &self.capabilities)
            .field("draft_bytes", &self.draft.len())
            .field("submission_count", &self.submissions.len())
            .field("session_error_count", &self.session_errors.len())
            .field("last_offset", &self.last_offset)
            .field("last_attempt", &self.last_attempt)
            .field("last_event_sequence", &self.last_event_sequence)
            .finish()
    }
}

struct ReplayState {
    recovered: RecoveredConversation,
    max_seq_by_attempt: HashMap<AttemptId, u32>,
    submission_index: HashMap<SubmissionId, usize>,
    request_index: HashMap<(AttemptId, RequestId), (usize, usize)>,
    pending_input_answers: HashMap<(AttemptId, RequestId), String>,
    resolved_requests: HashMap<(AttemptId, RequestId), ()>,
}

/// Reconstructs conversation state from ordered durable records.
/// Duplicate or out-of-order events are ignored without duplicating text or decisions.
pub fn recover_records(
    conversation: Conversation,
    records: &[StoredRecord],
) -> RecoveredConversation {
    let mut state = ReplayState {
        recovered: RecoveredConversation {
            conversation,
            model: None,
            capabilities: Capabilities::default(),
            draft: String::new(),
            submissions: Vec::new(),
            session_errors: Vec::new(),
            last_offset: JournalOffset(0),
            last_attempt: None,
            last_event_sequence: None,
        },
        max_seq_by_attempt: HashMap::new(),
        submission_index: HashMap::new(),
        request_index: HashMap::new(),
        pending_input_answers: HashMap::new(),
        resolved_requests: HashMap::new(),
    };

    for record in records {
        if record.scope.conversation != state.recovered.conversation {
            continue;
        }
        if record.offset > state.recovered.last_offset {
            state.recovered.last_offset = record.offset;
        }
        state.recovered.last_attempt = Some(record.scope.attempt.clone());
        match &record.payload {
            RecordPayload::Intent(intent) => apply_intent(&mut state, record, intent),
            RecordPayload::Event { sequence, event } => {
                apply_event(&mut state, &record.scope.attempt, *sequence, event);
            }
        }
    }

    state.recovered
}

fn apply_intent(state: &mut ReplayState, record: &StoredRecord, intent: &JournalIntent) {
    match intent {
        JournalIntent::Start { model, .. } => {
            if let Some(model) = model {
                state.recovered.model = Some(model.clone());
            }
        }
        JournalIntent::SelectModel { model } => {
            state.recovered.model = Some(model.clone());
        }
        JournalIntent::SaveDraft { text } => {
            state.recovered.draft = text.clone();
        }
        JournalIntent::Submit {
            turn,
            mode,
            text,
            attachments,
        } => {
            apply_submit_intent(state, record, turn, *mode, text, attachments);
        }
        JournalIntent::Permission {
            turn,
            request_id,
            decision,
        } => {
            let key = (record.scope.attempt.clone(), request_id.clone());
            if state.resolved_requests.contains_key(&key) {
                return;
            }
            if let Some(&(sub_idx, req_idx)) = state.request_index.get(&key) {
                let sub = &mut state.recovered.submissions[sub_idx];
                let req = &mut sub.requests[req_idx];
                if sub.turn == *turn
                    && matches!(req.kind, RequestKind::Permission { .. })
                    && req.resolution == RequestResolution::Expired
                {
                    req.resolution = RequestResolution::UnconfirmedPermission {
                        decision: *decision,
                    };
                }
            }
        }
        JournalIntent::Input {
            turn,
            request_id,
            answer,
        } => {
            let key = (record.scope.attempt.clone(), request_id.clone());
            if state.resolved_requests.contains_key(&key) {
                return;
            }
            if let Some(&(sub_idx, req_idx)) = state.request_index.get(&key) {
                let sub = &mut state.recovered.submissions[sub_idx];
                let req = &mut sub.requests[req_idx];
                if sub.turn == *turn
                    && matches!(req.kind, RequestKind::Input { .. })
                    && req.resolution == RequestResolution::Expired
                {
                    state.pending_input_answers.insert(key, answer.clone());
                    req.resolution = RequestResolution::UnconfirmedInput {
                        answer: answer.clone(),
                    };
                }
            }
        }
        JournalIntent::Resume { .. } | JournalIntent::Stop { .. } => {}
    }
}

fn apply_submit_intent(
    state: &mut ReplayState,
    record: &StoredRecord,
    turn: &Turn,
    mode: SendMode,
    text: &str,
    attachments: &[AttachmentId],
) {
    if let Some(&idx) = state.submission_index.get(&turn.submission) {
        let existing = &mut state.recovered.submissions[idx];
        let can_promote =
            existing.mode == SendMode::Queue && existing.delivery == DeliveryState::Queued;
        let can_retry =
            existing.mode == SendMode::Send && existing.delivery == DeliveryState::NotSent;
        if (can_promote || can_retry)
            && existing.outcome == TurnOutcome::Incomplete
            && mode == SendMode::Send
            && existing.turn == *turn
            && existing.text == text
            && existing.attachments == attachments
        {
            existing.attempt = record.scope.attempt.clone();
            existing.intent_offset = record.offset;
            existing.mode = SendMode::Send;
            existing.delivery = DeliveryState::Unconfirmed;
        }
        return;
    }
    let idx = state.recovered.submissions.len();
    state.submission_index.insert(turn.submission.clone(), idx);
    let delivery = if mode == SendMode::Queue {
        DeliveryState::Queued
    } else {
        DeliveryState::Unconfirmed
    };
    state.recovered.submissions.push(RecoveredSubmission {
        turn: turn.clone(),
        attempt: record.scope.attempt.clone(),
        intent_offset: record.offset,
        mode,
        text: text.to_owned(),
        attachments: attachments.to_vec(),
        delivery,
        text_output: String::new(),
        tools: Vec::new(),
        plan: Vec::new(),
        context: None,
        child_work: Vec::new(),
        requests: Vec::new(),
        outcome: TurnOutcome::Incomplete,
    });
}

fn apply_event(
    state: &mut ReplayState,
    attempt: &AttemptId,
    sequence: EventOrder,
    event: &JournalEvent,
) {
    let seq_num = sequence.0.get();
    if let Some(&max_seen) = state.max_seq_by_attempt.get(attempt)
        && seq_num <= max_seen
    {
        return;
    }
    state.max_seq_by_attempt.insert(attempt.clone(), seq_num);
    state.recovered.last_event_sequence = Some(sequence);

    match event {
        JournalEvent::Ready {
            capabilities,
            model,
        } => {
            state.recovered.capabilities = *capabilities;
            if let Some(model) = model {
                state.recovered.model = Some(model.clone());
            }
        }
        JournalEvent::Error { error } => {
            state.recovered.session_errors.push(*error);
        }
        JournalEvent::Turn { turn, update } => {
            apply_turn_update(state, attempt, turn, update);
        }
    }
}

fn apply_turn_update(
    state: &mut ReplayState,
    attempt: &AttemptId,
    turn: &Turn,
    update: &TurnUpdate,
) {
    let Some(&sub_idx) = state.submission_index.get(&turn.submission) else {
        return;
    };
    if state.recovered.submissions[sub_idx].turn != *turn {
        return;
    }
    match update {
        TurnUpdate::Delivery { state: next } => {
            let sub = &mut state.recovered.submissions[sub_idx];
            if *next == DeliveryState::Acknowledged || sub.delivery != DeliveryState::Acknowledged {
                sub.delivery = *next;
            }
        }
        TurnUpdate::Text { delta } => {
            let sub = &mut state.recovered.submissions[sub_idx];
            sub.delivery = DeliveryState::Acknowledged;
            sub.text_output.push_str(delta);
        }
        TurnUpdate::Tool {
            tool_call_id,
            title,
            status,
            output,
        } => {
            let sub = &mut state.recovered.submissions[sub_idx];
            sub.delivery = DeliveryState::Acknowledged;
            upsert_tool(&mut sub.tools, tool_call_id, title, *status, output);
        }
        TurnUpdate::Diff {
            tool_call_id,
            path,
            patch,
        } => {
            let sub = &mut state.recovered.submissions[sub_idx];
            sub.delivery = DeliveryState::Acknowledged;
            append_diff(&mut sub.tools, tool_call_id, path, patch);
        }
        TurnUpdate::Plan { steps } => {
            let sub = &mut state.recovered.submissions[sub_idx];
            sub.delivery = DeliveryState::Acknowledged;
            sub.plan = steps.clone();
        }
        TurnUpdate::Context { used, limit } => {
            let sub = &mut state.recovered.submissions[sub_idx];
            sub.delivery = DeliveryState::Acknowledged;
            sub.context = Some(ContextUsage {
                used: *used,
                limit: *limit,
            });
        }
        TurnUpdate::ChildWork {
            task_id,
            title,
            status,
        } => {
            let sub = &mut state.recovered.submissions[sub_idx];
            sub.delivery = DeliveryState::Acknowledged;
            upsert_child_work(&mut sub.child_work, task_id, title, *status);
        }
        TurnUpdate::PermissionRequested {
            request_id,
            tool_call_id,
            action,
            target,
        } => {
            let kind = RequestKind::Permission {
                tool_call_id: tool_call_id.clone(),
                action: action.clone(),
                target: target.clone(),
            };
            record_request(state, attempt, sub_idx, request_id, kind);
        }
        TurnUpdate::PermissionResolved {
            request_id,
            decision,
        } => resolve_permission_request(state, attempt, sub_idx, request_id, *decision),
        TurnUpdate::InputRequested {
            request_id,
            prompt,
            choices,
        } => {
            let kind = RequestKind::Input {
                prompt: prompt.clone(),
                choices: choices.clone(),
            };
            record_request(state, attempt, sub_idx, request_id, kind);
        }
        TurnUpdate::InputResolved { request_id } => {
            resolve_input_request(state, attempt, sub_idx, request_id);
        }
        TurnUpdate::Completed { reason } => {
            let sub = &mut state.recovered.submissions[sub_idx];
            sub.delivery = DeliveryState::Acknowledged;
            sub.outcome = TurnOutcome::Completed(*reason);
        }
        TurnUpdate::Failed { error } => {
            state.recovered.submissions[sub_idx].outcome = TurnOutcome::Failed(*error);
        }
    }
}

fn record_request(
    state: &mut ReplayState,
    attempt: &AttemptId,
    sub_idx: usize,
    request_id: &RequestId,
    kind: RequestKind,
) {
    let sub = &mut state.recovered.submissions[sub_idx];
    sub.delivery = DeliveryState::Acknowledged;
    let key = (attempt.clone(), request_id.clone());
    if let Entry::Vacant(entry) = state.request_index.entry(key) {
        let req_idx = sub.requests.len();
        sub.requests.push(RecoveredRequest {
            request_id: request_id.clone(),
            attempt: attempt.clone(),
            kind,
            resolution: RequestResolution::Expired,
        });
        entry.insert((sub_idx, req_idx));
    }
}

fn resolve_permission_request(
    state: &mut ReplayState,
    attempt: &AttemptId,
    sub_idx: usize,
    request_id: &RequestId,
    decision: PermissionDecision,
) {
    let sub = &mut state.recovered.submissions[sub_idx];
    sub.delivery = DeliveryState::Acknowledged;
    let key = (attempt.clone(), request_id.clone());
    if state.resolved_requests.contains_key(&key) {
        return;
    }
    if let Some(&(target_sub, req_idx)) = state.request_index.get(&key)
        && target_sub == sub_idx
        && matches!(sub.requests[req_idx].kind, RequestKind::Permission { .. })
    {
        sub.requests[req_idx].resolution = RequestResolution::ResolvedPermission { decision };
        state.resolved_requests.insert(key, ());
    }
}

fn resolve_input_request(
    state: &mut ReplayState,
    attempt: &AttemptId,
    sub_idx: usize,
    request_id: &RequestId,
) {
    let sub = &mut state.recovered.submissions[sub_idx];
    sub.delivery = DeliveryState::Acknowledged;
    let key = (attempt.clone(), request_id.clone());
    if state.resolved_requests.contains_key(&key) {
        return;
    }
    if let Some(&(target_sub, req_idx)) = state.request_index.get(&key)
        && target_sub == sub_idx
        && matches!(sub.requests[req_idx].kind, RequestKind::Input { .. })
    {
        let answer = state.pending_input_answers.remove(&key);
        sub.requests[req_idx].resolution = RequestResolution::ResolvedInput { answer };
        state.resolved_requests.insert(key, ());
    }
}

fn upsert_tool(
    tools: &mut Vec<RecoveredTool>,
    tool_call_id: &ToolCallId,
    title: &str,
    status: ToolStatus,
    output: &str,
) {
    if let Some(existing) = tools.iter_mut().find(|t| &t.tool_call_id == tool_call_id) {
        existing.title = title.to_owned();
        existing.status = status;
        existing.output = output.to_owned();
    } else {
        tools.push(RecoveredTool {
            tool_call_id: tool_call_id.clone(),
            title: title.to_owned(),
            status,
            output: output.to_owned(),
            diffs: Vec::new(),
        });
    }
}

fn append_diff(tools: &mut Vec<RecoveredTool>, tool_call_id: &ToolCallId, path: &str, patch: &str) {
    let diff = RecoveredDiff {
        path: path.to_owned(),
        patch: patch.to_owned(),
    };
    if let Some(existing) = tools.iter_mut().find(|t| &t.tool_call_id == tool_call_id) {
        existing.diffs.push(diff);
    } else {
        tools.push(RecoveredTool {
            tool_call_id: tool_call_id.clone(),
            title: String::new(),
            status: ToolStatus::Pending,
            output: String::new(),
            diffs: vec![diff],
        });
    }
}

fn upsert_child_work(
    items: &mut Vec<RecoveredChildWork>,
    task_id: &ToolCallId,
    title: &str,
    status: ToolStatus,
) {
    if let Some(existing) = items.iter_mut().find(|c| &c.task_id == task_id) {
        existing.title = title.to_owned();
        existing.status = status;
    } else {
        items.push(RecoveredChildWork {
            task_id: task_id.clone(),
            title: title.to_owned(),
            status,
        });
    }
}
