//! Lossless conversions between daemon IPC session frames and persistence types.

use crate::session_journal::JournalRecord;
use machina_domain::session::{
    Conversation as DomainConversation, EventOrder as DomainEventOrder,
    ExecutionHost as DomainExecutionHost, ProfileId as DomainProfileId,
    SessionScope as DomainScope, Turn as DomainTurn,
};
use machina_ipc_protocol::{
    AttachmentId, AttemptId, Capabilities, CommandFrame, Delivery, DistroId, EventFrame,
    EventOrder, ExecutionHost, ModelId, ModelSelection, PermissionDecision, ProfileId,
    ProtocolVersion, ProviderId, RequestId, SendMode, ServerId, SessionCommand, SessionError,
    SessionEvent, SessionId, SessionScope, StopReason, SubmissionId, ToolCallId, ToolStatus,
    TurnId, TurnRef, TurnUpdate, WorktreeId,
};
use machina_persistence::{
    Capabilities as DbCapabilities, DeliveryState as DbDeliveryState, FailureCode as DbFailureCode,
    JournalEvent as DbEvent, JournalIntent as DbIntent, ModelSelection as DbModelSelection,
    PermissionDecision as DbPermissionDecision, PersistenceError, RecordPayload,
    SendMode as DbSendMode, StopReason as DbStopReason, StoredRecord, ToolStatus as DbToolStatus,
    TurnUpdate as DbTurnUpdate,
};

pub(super) fn map_persistence_error(err: PersistenceError) -> SessionError {
    match err {
        PersistenceError::WriterConflict
        | PersistenceError::DuplicateSubmission
        | PersistenceError::DuplicateDecision => SessionError::Conflict,
        PersistenceError::StaleGeneration
        | PersistenceError::StaleAttempt
        | PersistenceError::HostBindingConflict
        | PersistenceError::ProfileBindingConflict
        | PersistenceError::ScopeMismatch
        | PersistenceError::ExpiredApproval
        | PersistenceError::DuplicateEvent { .. }
        | PersistenceError::OutOfOrderEvent { .. } => SessionError::Stale,
        PersistenceError::Busy => SessionError::Timeout,
        PersistenceError::InvalidRecord { .. } => SessionError::Invalid,
        PersistenceError::DiskFull
        | PersistenceError::ReadOnly
        | PersistenceError::Corruption { .. }
        | PersistenceError::InitializationFailed { .. }
        | PersistenceError::UnsupportedSchemaVersion { .. }
        | PersistenceError::MigrationFailed { .. }
        | PersistenceError::StorageIo { .. } => SessionError::Unavailable,
    }
}

pub(super) fn command_to_intent(command: &SessionCommand) -> DbIntent {
    match command {
        SessionCommand::Start { model, mcp_servers } => DbIntent::Start {
            model: model.as_ref().map(model_to_db),
            mcp_servers: mcp_servers.iter().map(|s| s.0.clone()).collect(),
        },
        SessionCommand::Resume { after } => DbIntent::Resume { after: *after },
        SessionCommand::SelectModel { model } => DbIntent::SelectModel {
            model: model_to_db(model),
        },
        SessionCommand::Submit {
            turn,
            mode,
            text,
            attachments,
        } => DbIntent::Submit {
            turn: turn.into(),
            mode: send_mode_to_db(*mode),
            text: text.clone(),
            attachments: attachments.iter().map(|a| a.0.clone()).collect(),
        },
        SessionCommand::Stop { turn } => DbIntent::Stop { turn: turn.into() },
        SessionCommand::Permission {
            turn,
            request_id,
            decision,
        } => DbIntent::Permission {
            turn: turn.into(),
            request_id: request_id.0.clone(),
            decision: permission_to_db(*decision),
        },
        SessionCommand::Input {
            turn,
            request_id,
            answer,
        } => DbIntent::Input {
            turn: turn.into(),
            request_id: request_id.0.clone(),
            answer: answer.clone(),
        },
        SessionCommand::SaveDraft { text } => DbIntent::SaveDraft { text: text.clone() },
    }
}

pub(super) fn intent_to_command(intent: DbIntent) -> SessionCommand {
    match intent {
        DbIntent::Start { model, mcp_servers } => SessionCommand::Start {
            model: model.map(db_to_model),
            mcp_servers: mcp_servers.into_iter().map(ServerId).collect(),
        },
        DbIntent::Resume { after } => SessionCommand::Resume { after },
        DbIntent::SelectModel { model } => SessionCommand::SelectModel {
            model: db_to_model(model),
        },
        DbIntent::Submit {
            turn,
            mode,
            text,
            attachments,
        } => SessionCommand::Submit {
            turn: db_to_turn(turn),
            mode: db_to_send_mode(mode),
            text,
            attachments: attachments.into_iter().map(AttachmentId).collect(),
        },
        DbIntent::Stop { turn } => SessionCommand::Stop {
            turn: db_to_turn(turn),
        },
        DbIntent::Permission {
            turn,
            request_id,
            decision,
        } => SessionCommand::Permission {
            turn: db_to_turn(turn),
            request_id: RequestId(request_id),
            decision: db_to_permission(decision),
        },
        DbIntent::Input {
            turn,
            request_id,
            answer,
        } => SessionCommand::Input {
            turn: db_to_turn(turn),
            request_id: RequestId(request_id),
            answer,
        },
        DbIntent::SaveDraft { text } => SessionCommand::SaveDraft { text },
    }
}

pub(super) fn event_to_db(event: &SessionEvent) -> DbEvent {
    match event {
        SessionEvent::Ready {
            capabilities,
            model,
        } => DbEvent::Ready {
            capabilities: caps_to_db(*capabilities),
            model: model.as_ref().map(model_to_db),
        },
        SessionEvent::Turn { turn, update } => DbEvent::Turn {
            turn: turn.into(),
            update: update_to_db(update),
        },
        SessionEvent::Error { error } => DbEvent::Error {
            error: error_to_db(*error),
        },
    }
}

pub(super) fn db_to_event(event: DbEvent) -> SessionEvent {
    match event {
        DbEvent::Ready {
            capabilities,
            model,
        } => SessionEvent::Ready {
            capabilities: db_to_caps(capabilities),
            model: model.map(db_to_model),
        },
        DbEvent::Turn { turn, update } => SessionEvent::Turn {
            turn: db_to_turn(turn),
            update: db_to_update(update),
        },
        DbEvent::Error { error } => SessionEvent::Error {
            error: db_to_error(error),
        },
    }
}

pub(super) fn stored_to_journal_record(record: StoredRecord) -> JournalRecord {
    let scope = domain_to_wire_scope(record.scope);
    match record.payload {
        RecordPayload::Intent(intent) => JournalRecord::Intent(CommandFrame {
            protocol_version: ProtocolVersion,
            scope,
            command: intent_to_command(intent),
        }),
        RecordPayload::Event { sequence, event } => JournalRecord::Event(EventFrame {
            protocol_version: ProtocolVersion,
            scope,
            sequence: EventOrder(sequence.0),
            event: db_to_event(event),
        }),
    }
}

pub(super) fn journal_record_to_stored(offset: u64, record: &JournalRecord) -> StoredRecord {
    match record {
        JournalRecord::Intent(frame) => StoredRecord {
            offset: machina_persistence::JournalOffset(offset),
            scope: (&frame.scope).into(),
            payload: RecordPayload::Intent(command_to_intent(&frame.command)),
        },
        JournalRecord::Event(frame) => StoredRecord {
            offset: machina_persistence::JournalOffset(offset),
            scope: (&frame.scope).into(),
            payload: RecordPayload::Event {
                sequence: DomainEventOrder(frame.sequence.0),
                event: event_to_db(&frame.event),
            },
        },
    }
}

fn domain_to_wire_scope(scope: DomainScope) -> SessionScope {
    let DomainConversation {
        host,
        worktree,
        provider,
        profile,
        session,
    } = scope.conversation;
    let host = match host {
        DomainExecutionHost::Windows => ExecutionHost::Windows {},
        DomainExecutionHost::MacOS => ExecutionHost::MacOS {},
        DomainExecutionHost::Linux => ExecutionHost::Linux {},
        DomainExecutionHost::Wsl(distro) => ExecutionHost::Wsl {
            distro: DistroId(distro),
        },
    };
    let DomainProfileId(profile_id) = profile;
    SessionScope {
        host,
        worktree_id: WorktreeId(worktree),
        provider_id: ProviderId(provider),
        profile_id: ProfileId(profile_id),
        session_id: SessionId(session),
        attempt_id: AttemptId(scope.attempt),
    }
}

fn db_to_turn(turn: DomainTurn) -> TurnRef {
    TurnRef {
        turn_id: TurnId(turn.turn),
        submission_id: SubmissionId(turn.submission),
    }
}

fn model_to_db(model: &ModelSelection) -> DbModelSelection {
    DbModelSelection {
        model_id: model.model_id.0.clone(),
        effort: model.effort.clone(),
    }
}

fn db_to_model(model: DbModelSelection) -> ModelSelection {
    ModelSelection {
        model_id: ModelId(model.model_id),
        effort: model.effort,
    }
}

fn caps_to_db(c: Capabilities) -> DbCapabilities {
    DbCapabilities {
        resume: c.resume,
        queue: c.queue,
        steer: c.steer,
        permissions: c.permissions,
        input: c.input,
        attachments: c.attachments,
        mcp: c.mcp,
        model_selection: c.model_selection,
        effort: c.effort,
        plans: c.plans,
        context: c.context,
        child_work: c.child_work,
    }
}

fn db_to_caps(c: DbCapabilities) -> Capabilities {
    Capabilities {
        resume: c.resume,
        queue: c.queue,
        steer: c.steer,
        permissions: c.permissions,
        input: c.input,
        attachments: c.attachments,
        mcp: c.mcp,
        model_selection: c.model_selection,
        effort: c.effort,
        plans: c.plans,
        context: c.context,
        child_work: c.child_work,
    }
}

fn send_mode_to_db(mode: SendMode) -> DbSendMode {
    match mode {
        SendMode::Send => DbSendMode::Send,
        SendMode::Queue => DbSendMode::Queue,
        SendMode::Steer => DbSendMode::Steer,
    }
}

fn db_to_send_mode(mode: DbSendMode) -> SendMode {
    match mode {
        DbSendMode::Send => SendMode::Send,
        DbSendMode::Queue => SendMode::Queue,
        DbSendMode::Steer => SendMode::Steer,
    }
}

fn permission_to_db(decision: PermissionDecision) -> DbPermissionDecision {
    match decision {
        PermissionDecision::AllowOnce => DbPermissionDecision::AllowOnce,
        PermissionDecision::Deny => DbPermissionDecision::Deny,
        PermissionDecision::Dismiss => DbPermissionDecision::Dismiss,
    }
}

fn db_to_permission(decision: DbPermissionDecision) -> PermissionDecision {
    match decision {
        DbPermissionDecision::AllowOnce => PermissionDecision::AllowOnce,
        DbPermissionDecision::Deny => PermissionDecision::Deny,
        DbPermissionDecision::Dismiss => PermissionDecision::Dismiss,
    }
}

fn delivery_to_db(state: Delivery) -> DbDeliveryState {
    match state {
        Delivery::Queued => DbDeliveryState::Queued,
        Delivery::Acknowledged => DbDeliveryState::Acknowledged,
        Delivery::NotSent => DbDeliveryState::NotSent,
        Delivery::Unconfirmed => DbDeliveryState::Unconfirmed,
    }
}

fn db_to_delivery(state: DbDeliveryState) -> Delivery {
    match state {
        DbDeliveryState::Queued => Delivery::Queued,
        DbDeliveryState::Acknowledged => Delivery::Acknowledged,
        DbDeliveryState::NotSent => Delivery::NotSent,
        DbDeliveryState::Unconfirmed => Delivery::Unconfirmed,
    }
}

fn tool_status_to_db(status: ToolStatus) -> DbToolStatus {
    match status {
        ToolStatus::Pending => DbToolStatus::Pending,
        ToolStatus::Running => DbToolStatus::Running,
        ToolStatus::Completed => DbToolStatus::Completed,
        ToolStatus::Denied => DbToolStatus::Denied,
        ToolStatus::Failed => DbToolStatus::Failed,
        ToolStatus::Cancelled => DbToolStatus::Cancelled,
    }
}

fn db_to_tool_status(status: DbToolStatus) -> ToolStatus {
    match status {
        DbToolStatus::Pending => ToolStatus::Pending,
        DbToolStatus::Running => ToolStatus::Running,
        DbToolStatus::Completed => ToolStatus::Completed,
        DbToolStatus::Denied => ToolStatus::Denied,
        DbToolStatus::Failed => ToolStatus::Failed,
        DbToolStatus::Cancelled => ToolStatus::Cancelled,
    }
}

fn stop_reason_to_db(reason: StopReason) -> DbStopReason {
    match reason {
        StopReason::EndTurn => DbStopReason::EndTurn,
        StopReason::Cancelled => DbStopReason::Cancelled,
        StopReason::MaxTokens => DbStopReason::MaxTokens,
        StopReason::MaxTurnRequests => DbStopReason::MaxTurnRequests,
        StopReason::Refusal => DbStopReason::Refusal,
        StopReason::Error => DbStopReason::Error,
    }
}

fn db_to_stop_reason(reason: DbStopReason) -> StopReason {
    match reason {
        DbStopReason::EndTurn => StopReason::EndTurn,
        DbStopReason::Cancelled => StopReason::Cancelled,
        DbStopReason::MaxTokens => StopReason::MaxTokens,
        DbStopReason::MaxTurnRequests => StopReason::MaxTurnRequests,
        DbStopReason::Refusal => StopReason::Refusal,
        DbStopReason::Error => StopReason::Error,
    }
}

fn error_to_db(error: SessionError) -> DbFailureCode {
    match error {
        SessionError::Invalid => DbFailureCode::Invalid,
        SessionError::Stale => DbFailureCode::Stale,
        SessionError::Unsupported => DbFailureCode::Unsupported,
        SessionError::Unavailable => DbFailureCode::Unavailable,
        SessionError::AuthenticationRequired => DbFailureCode::AuthenticationRequired,
        SessionError::Interrupted => DbFailureCode::Interrupted,
        SessionError::Conflict => DbFailureCode::Conflict,
        SessionError::Timeout => DbFailureCode::Timeout,
    }
}

fn db_to_error(error: DbFailureCode) -> SessionError {
    match error {
        DbFailureCode::Invalid => SessionError::Invalid,
        DbFailureCode::Stale => SessionError::Stale,
        DbFailureCode::Unsupported => SessionError::Unsupported,
        DbFailureCode::Unavailable => SessionError::Unavailable,
        DbFailureCode::AuthenticationRequired => SessionError::AuthenticationRequired,
        DbFailureCode::Interrupted => SessionError::Interrupted,
        DbFailureCode::Conflict => SessionError::Conflict,
        DbFailureCode::Timeout => SessionError::Timeout,
    }
}

fn update_to_db(update: &TurnUpdate) -> DbTurnUpdate {
    match update {
        TurnUpdate::Delivery { state } => DbTurnUpdate::Delivery {
            state: delivery_to_db(*state),
        },
        TurnUpdate::Text { delta } => DbTurnUpdate::Text {
            delta: delta.clone(),
        },
        TurnUpdate::Tool {
            tool_call_id,
            title,
            status,
            output,
        } => DbTurnUpdate::Tool {
            tool_call_id: tool_call_id.0.clone(),
            title: title.clone(),
            status: tool_status_to_db(*status),
            output: output.clone(),
        },
        TurnUpdate::Diff {
            tool_call_id,
            path,
            patch,
        } => DbTurnUpdate::Diff {
            tool_call_id: tool_call_id.0.clone(),
            path: path.clone(),
            patch: patch.clone(),
        },
        TurnUpdate::Plan { steps } => DbTurnUpdate::Plan {
            steps: steps.clone(),
        },
        TurnUpdate::Context { used, limit } => DbTurnUpdate::Context {
            used: *used,
            limit: *limit,
        },
        TurnUpdate::ChildWork {
            task_id,
            title,
            status,
        } => DbTurnUpdate::ChildWork {
            task_id: task_id.0.clone(),
            title: title.clone(),
            status: tool_status_to_db(*status),
        },
        TurnUpdate::PermissionRequested {
            request_id,
            tool_call_id,
            action,
            target,
        } => DbTurnUpdate::PermissionRequested {
            request_id: request_id.0.clone(),
            tool_call_id: tool_call_id.0.clone(),
            action: action.clone(),
            target: target.clone(),
        },
        TurnUpdate::PermissionResolved {
            request_id,
            decision,
        } => DbTurnUpdate::PermissionResolved {
            request_id: request_id.0.clone(),
            decision: permission_to_db(*decision),
        },
        TurnUpdate::InputRequested {
            request_id,
            prompt,
            choices,
        } => DbTurnUpdate::InputRequested {
            request_id: request_id.0.clone(),
            prompt: prompt.clone(),
            choices: choices.clone(),
        },
        TurnUpdate::InputResolved { request_id } => DbTurnUpdate::InputResolved {
            request_id: request_id.0.clone(),
        },
        TurnUpdate::Completed { reason } => DbTurnUpdate::Completed {
            reason: stop_reason_to_db(*reason),
        },
        TurnUpdate::Failed { error } => DbTurnUpdate::Failed {
            error: error_to_db(*error),
        },
    }
}

fn db_to_update(update: DbTurnUpdate) -> TurnUpdate {
    match update {
        DbTurnUpdate::Delivery { state } => TurnUpdate::Delivery {
            state: db_to_delivery(state),
        },
        DbTurnUpdate::Text { delta } => TurnUpdate::Text { delta },
        DbTurnUpdate::Tool {
            tool_call_id,
            title,
            status,
            output,
        } => TurnUpdate::Tool {
            tool_call_id: ToolCallId(tool_call_id),
            title,
            status: db_to_tool_status(status),
            output,
        },
        DbTurnUpdate::Diff {
            tool_call_id,
            path,
            patch,
        } => TurnUpdate::Diff {
            tool_call_id: ToolCallId(tool_call_id),
            path,
            patch,
        },
        DbTurnUpdate::Plan { steps } => TurnUpdate::Plan { steps },
        DbTurnUpdate::Context { used, limit } => TurnUpdate::Context { used, limit },
        DbTurnUpdate::ChildWork {
            task_id,
            title,
            status,
        } => TurnUpdate::ChildWork {
            task_id: ToolCallId(task_id),
            title,
            status: db_to_tool_status(status),
        },
        DbTurnUpdate::PermissionRequested {
            request_id,
            tool_call_id,
            action,
            target,
        } => TurnUpdate::PermissionRequested {
            request_id: RequestId(request_id),
            tool_call_id: ToolCallId(tool_call_id),
            action,
            target,
        },
        DbTurnUpdate::PermissionResolved {
            request_id,
            decision,
        } => TurnUpdate::PermissionResolved {
            request_id: RequestId(request_id),
            decision: db_to_permission(decision),
        },
        DbTurnUpdate::InputRequested {
            request_id,
            prompt,
            choices,
        } => TurnUpdate::InputRequested {
            request_id: RequestId(request_id),
            prompt,
            choices,
        },
        DbTurnUpdate::InputResolved { request_id } => TurnUpdate::InputResolved {
            request_id: RequestId(request_id),
        },
        DbTurnUpdate::Completed { reason } => TurnUpdate::Completed {
            reason: db_to_stop_reason(reason),
        },
        DbTurnUpdate::Failed { error } => TurnUpdate::Failed {
            error: db_to_error(error),
        },
    }
}
