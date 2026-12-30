//! Private typed JSON encoding for durable journal records.

use crate::{
    error::PersistenceError,
    model::{
        Capabilities, DeliveryState, FailureCode, JournalEvent, JournalIntent, ModelSelection,
        PermissionDecision, SendMode, StopReason, ToolStatus, TurnUpdate,
    },
};
use machina_domain::session::{
    AttachmentId, DistroId, ExecutionHost, ModelId, RequestId, ServerId, SubmissionId, ToolCallId,
    Turn, TurnId,
};
use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TurnDto {
    turn_id: String,
    submission_id: String,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ModelDto {
    model_id: String,
    effort: Option<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CapabilitiesDto {
    resume: bool,
    queue: bool,
    steer: bool,
    permissions: bool,
    input: bool,
    attachments: bool,
    mcp: bool,
    model_selection: bool,
    effort: bool,
    plans: bool,
    context: bool,
    child_work: bool,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum SendModeDto {
    Send,
    Queue,
    Steer,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum PermissionDecisionDto {
    AllowOnce,
    Deny,
    Dismiss,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum DeliveryStateDto {
    Queued,
    Acknowledged,
    NotSent,
    Unconfirmed,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum ToolStatusDto {
    Pending,
    Running,
    Completed,
    Denied,
    Failed,
    Cancelled,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum StopReasonDto {
    EndTurn,
    Cancelled,
    MaxTokens,
    MaxTurnRequests,
    Refusal,
    Error,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum FailureCodeDto {
    Invalid,
    Stale,
    Unsupported,
    Unavailable,
    AuthenticationRequired,
    Interrupted,
    Conflict,
    Timeout,
}

#[derive(Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum StoredIntentDto {
    Start {
        model: Option<ModelDto>,
        mcp_servers: Vec<String>,
    },
    Resume {
        after: u32,
    },
    SelectModel {
        model: ModelDto,
    },
    Submit {
        turn: TurnDto,
        mode: SendModeDto,
        text: String,
        attachments: Vec<String>,
    },
    Stop {
        turn: TurnDto,
    },
    Permission {
        turn: TurnDto,
        request_id: String,
        decision: PermissionDecisionDto,
    },
    Input {
        turn: TurnDto,
        request_id: String,
        answer: String,
    },
    SaveDraft {
        text: String,
    },
}

#[derive(Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum TurnUpdateDto {
    Delivery {
        state: DeliveryStateDto,
    },
    Text {
        delta: String,
    },
    Tool {
        tool_call_id: String,
        title: String,
        status: ToolStatusDto,
        output: String,
    },
    Diff {
        tool_call_id: String,
        path: String,
        patch: String,
    },
    Plan {
        steps: Vec<String>,
    },
    Context {
        used: u32,
        limit: u32,
    },
    ChildWork {
        task_id: String,
        title: String,
        status: ToolStatusDto,
    },
    PermissionRequested {
        request_id: String,
        tool_call_id: String,
        action: String,
        target: String,
    },
    PermissionResolved {
        request_id: String,
        decision: PermissionDecisionDto,
    },
    InputRequested {
        request_id: String,
        prompt: String,
        choices: Vec<String>,
    },
    InputResolved {
        request_id: String,
    },
    Completed {
        reason: StopReasonDto,
    },
    Failed {
        error: FailureCodeDto,
    },
}

#[derive(Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum StoredEventDto {
    Ready {
        capabilities: CapabilitiesDto,
        model: Option<ModelDto>,
    },
    Turn {
        turn: TurnDto,
        update: TurnUpdateDto,
    },
    Error {
        error: FailureCodeDto,
    },
}

pub(crate) fn host_to_columns(host: &ExecutionHost) -> (&'static str, &str) {
    match host {
        ExecutionHost::Windows => ("windows", ""),
        ExecutionHost::MacOS => ("macos", ""),
        ExecutionHost::Linux => ("linux", ""),
        ExecutionHost::Wsl(distro) => ("wsl", distro.as_str()),
    }
}

pub(crate) fn host_kind_label(host: &ExecutionHost) -> &'static str {
    host_to_columns(host).0
}

pub(crate) fn columns_to_host(kind: &str, distro: &str) -> Result<ExecutionHost, PersistenceError> {
    match (kind, distro) {
        ("windows", "") => Ok(ExecutionHost::Windows),
        ("macos", "") => Ok(ExecutionHost::MacOS),
        ("linux", "") => Ok(ExecutionHost::Linux),
        ("wsl", name) => {
            DistroId::new(name)
                .map(ExecutionHost::Wsl)
                .map_err(|_| PersistenceError::Corruption {
                    stage: "decode_host",
                })
        }
        _ => Err(PersistenceError::Corruption {
            stage: "decode_host",
        }),
    }
}

pub(crate) fn send_mode_label(mode: SendMode) -> &'static str {
    match mode {
        SendMode::Send => "send",
        SendMode::Queue => "queue",
        SendMode::Steer => "steer",
    }
}

pub(crate) fn delivery_state_label(state: DeliveryState) -> &'static str {
    match state {
        DeliveryState::Queued => "queued",
        DeliveryState::Acknowledged => "acknowledged",
        DeliveryState::NotSent => "not_sent",
        DeliveryState::Unconfirmed => "unconfirmed",
    }
}

pub(crate) fn encode_intent(intent: &JournalIntent) -> Result<String, PersistenceError> {
    let dto = match intent {
        JournalIntent::Start { model, mcp_servers } => StoredIntentDto::Start {
            model: model.as_ref().map(model_to_dto),
            mcp_servers: mcp_servers.iter().map(|s| s.as_str().to_owned()).collect(),
        },
        JournalIntent::Resume { after } => StoredIntentDto::Resume { after: *after },
        JournalIntent::SelectModel { model } => StoredIntentDto::SelectModel {
            model: model_to_dto(model),
        },
        JournalIntent::Submit {
            turn,
            mode,
            text,
            attachments,
        } => StoredIntentDto::Submit {
            turn: turn_to_dto(turn),
            mode: send_mode_to_dto(*mode),
            text: text.clone(),
            attachments: attachments.iter().map(|a| a.as_str().to_owned()).collect(),
        },
        JournalIntent::Stop { turn } => StoredIntentDto::Stop {
            turn: turn_to_dto(turn),
        },
        JournalIntent::Permission {
            turn,
            request_id,
            decision,
        } => StoredIntentDto::Permission {
            turn: turn_to_dto(turn),
            request_id: request_id.as_str().to_owned(),
            decision: permission_to_dto(*decision),
        },
        JournalIntent::Input {
            turn,
            request_id,
            answer,
        } => StoredIntentDto::Input {
            turn: turn_to_dto(turn),
            request_id: request_id.as_str().to_owned(),
            answer: answer.clone(),
        },
        JournalIntent::SaveDraft { text } => StoredIntentDto::SaveDraft { text: text.clone() },
    };
    serde_json::to_string(&dto).map_err(|_| PersistenceError::InvalidRecord {
        reason: "failed to encode intent",
    })
}

pub(crate) fn decode_intent(raw: &str) -> Result<JournalIntent, PersistenceError> {
    let dto: StoredIntentDto =
        serde_json::from_str(raw).map_err(|_| PersistenceError::Corruption {
            stage: "decode_intent",
        })?;
    let corrupt = || PersistenceError::Corruption {
        stage: "decode_intent",
    };
    match dto {
        StoredIntentDto::Start { model, mcp_servers } => Ok(JournalIntent::Start {
            model: model.map(|m| dto_to_model(m, corrupt)).transpose()?,
            mcp_servers: mcp_servers
                .into_iter()
                .map(|s| ServerId::new(s).map_err(|_| corrupt()))
                .collect::<Result<Vec<_>, _>>()?,
        }),
        StoredIntentDto::Resume { after } => Ok(JournalIntent::Resume { after }),
        StoredIntentDto::SelectModel { model } => Ok(JournalIntent::SelectModel {
            model: dto_to_model(model, corrupt)?,
        }),
        StoredIntentDto::Submit {
            turn,
            mode,
            text,
            attachments,
        } => Ok(JournalIntent::Submit {
            turn: dto_to_turn(turn, corrupt)?,
            mode: dto_to_send_mode(mode),
            text,
            attachments: attachments
                .into_iter()
                .map(|a| AttachmentId::new(a).map_err(|_| corrupt()))
                .collect::<Result<Vec<_>, _>>()?,
        }),
        StoredIntentDto::Stop { turn } => Ok(JournalIntent::Stop {
            turn: dto_to_turn(turn, corrupt)?,
        }),
        StoredIntentDto::Permission {
            turn,
            request_id,
            decision,
        } => Ok(JournalIntent::Permission {
            turn: dto_to_turn(turn, corrupt)?,
            request_id: RequestId::new(request_id).map_err(|_| corrupt())?,
            decision: dto_to_permission(decision),
        }),
        StoredIntentDto::Input {
            turn,
            request_id,
            answer,
        } => Ok(JournalIntent::Input {
            turn: dto_to_turn(turn, corrupt)?,
            request_id: RequestId::new(request_id).map_err(|_| corrupt())?,
            answer,
        }),
        StoredIntentDto::SaveDraft { text } => Ok(JournalIntent::SaveDraft { text }),
    }
}

pub(crate) fn encode_event(event: &JournalEvent) -> Result<String, PersistenceError> {
    let dto = match event {
        JournalEvent::Ready {
            capabilities,
            model,
        } => StoredEventDto::Ready {
            capabilities: caps_to_dto(*capabilities),
            model: model.as_ref().map(model_to_dto),
        },
        JournalEvent::Turn { turn, update } => StoredEventDto::Turn {
            turn: turn_to_dto(turn),
            update: update_to_dto(update),
        },
        JournalEvent::Error { error } => StoredEventDto::Error {
            error: failure_to_dto(*error),
        },
    };
    serde_json::to_string(&dto).map_err(|_| PersistenceError::InvalidRecord {
        reason: "failed to encode event",
    })
}

pub(crate) fn decode_event(raw: &str) -> Result<JournalEvent, PersistenceError> {
    let dto: StoredEventDto =
        serde_json::from_str(raw).map_err(|_| PersistenceError::Corruption {
            stage: "decode_event",
        })?;
    let corrupt = || PersistenceError::Corruption {
        stage: "decode_event",
    };
    match dto {
        StoredEventDto::Ready {
            capabilities,
            model,
        } => Ok(JournalEvent::Ready {
            capabilities: dto_to_caps(capabilities),
            model: model.map(|m| dto_to_model(m, corrupt)).transpose()?,
        }),
        StoredEventDto::Turn { turn, update } => Ok(JournalEvent::Turn {
            turn: dto_to_turn(turn, corrupt)?,
            update: dto_to_update(update, corrupt)?,
        }),
        StoredEventDto::Error { error } => Ok(JournalEvent::Error {
            error: dto_to_failure(error),
        }),
    }
}

fn turn_to_dto(turn: &Turn) -> TurnDto {
    TurnDto {
        turn_id: turn.turn.as_str().to_owned(),
        submission_id: turn.submission.as_str().to_owned(),
    }
}

fn dto_to_turn(dto: TurnDto, corrupt: fn() -> PersistenceError) -> Result<Turn, PersistenceError> {
    Ok(Turn {
        turn: TurnId::new(dto.turn_id).map_err(|_| corrupt())?,
        submission: SubmissionId::new(dto.submission_id).map_err(|_| corrupt())?,
    })
}

fn model_to_dto(model: &ModelSelection) -> ModelDto {
    ModelDto {
        model_id: model.model_id.as_str().to_owned(),
        effort: model.effort.clone(),
    }
}

fn dto_to_model(
    dto: ModelDto,
    corrupt: fn() -> PersistenceError,
) -> Result<ModelSelection, PersistenceError> {
    Ok(ModelSelection {
        model_id: ModelId::new(dto.model_id).map_err(|_| corrupt())?,
        effort: dto.effort,
    })
}

fn caps_to_dto(c: Capabilities) -> CapabilitiesDto {
    CapabilitiesDto {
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

fn dto_to_caps(c: CapabilitiesDto) -> Capabilities {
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

fn send_mode_to_dto(mode: SendMode) -> SendModeDto {
    match mode {
        SendMode::Send => SendModeDto::Send,
        SendMode::Queue => SendModeDto::Queue,
        SendMode::Steer => SendModeDto::Steer,
    }
}

fn dto_to_send_mode(mode: SendModeDto) -> SendMode {
    match mode {
        SendModeDto::Send => SendMode::Send,
        SendModeDto::Queue => SendMode::Queue,
        SendModeDto::Steer => SendMode::Steer,
    }
}

fn permission_to_dto(decision: PermissionDecision) -> PermissionDecisionDto {
    match decision {
        PermissionDecision::AllowOnce => PermissionDecisionDto::AllowOnce,
        PermissionDecision::Deny => PermissionDecisionDto::Deny,
        PermissionDecision::Dismiss => PermissionDecisionDto::Dismiss,
    }
}

fn dto_to_permission(decision: PermissionDecisionDto) -> PermissionDecision {
    match decision {
        PermissionDecisionDto::AllowOnce => PermissionDecision::AllowOnce,
        PermissionDecisionDto::Deny => PermissionDecision::Deny,
        PermissionDecisionDto::Dismiss => PermissionDecision::Dismiss,
    }
}

fn delivery_to_dto(state: DeliveryState) -> DeliveryStateDto {
    match state {
        DeliveryState::Queued => DeliveryStateDto::Queued,
        DeliveryState::Acknowledged => DeliveryStateDto::Acknowledged,
        DeliveryState::NotSent => DeliveryStateDto::NotSent,
        DeliveryState::Unconfirmed => DeliveryStateDto::Unconfirmed,
    }
}

fn dto_to_delivery(state: DeliveryStateDto) -> DeliveryState {
    match state {
        DeliveryStateDto::Queued => DeliveryState::Queued,
        DeliveryStateDto::Acknowledged => DeliveryState::Acknowledged,
        DeliveryStateDto::NotSent => DeliveryState::NotSent,
        DeliveryStateDto::Unconfirmed => DeliveryState::Unconfirmed,
    }
}

fn tool_status_to_dto(status: ToolStatus) -> ToolStatusDto {
    match status {
        ToolStatus::Pending => ToolStatusDto::Pending,
        ToolStatus::Running => ToolStatusDto::Running,
        ToolStatus::Completed => ToolStatusDto::Completed,
        ToolStatus::Denied => ToolStatusDto::Denied,
        ToolStatus::Failed => ToolStatusDto::Failed,
        ToolStatus::Cancelled => ToolStatusDto::Cancelled,
    }
}

fn dto_to_tool_status(status: ToolStatusDto) -> ToolStatus {
    match status {
        ToolStatusDto::Pending => ToolStatus::Pending,
        ToolStatusDto::Running => ToolStatus::Running,
        ToolStatusDto::Completed => ToolStatus::Completed,
        ToolStatusDto::Denied => ToolStatus::Denied,
        ToolStatusDto::Failed => ToolStatus::Failed,
        ToolStatusDto::Cancelled => ToolStatus::Cancelled,
    }
}

fn stop_reason_to_dto(reason: StopReason) -> StopReasonDto {
    match reason {
        StopReason::EndTurn => StopReasonDto::EndTurn,
        StopReason::Cancelled => StopReasonDto::Cancelled,
        StopReason::MaxTokens => StopReasonDto::MaxTokens,
        StopReason::MaxTurnRequests => StopReasonDto::MaxTurnRequests,
        StopReason::Refusal => StopReasonDto::Refusal,
        StopReason::Error => StopReasonDto::Error,
    }
}

fn dto_to_stop_reason(reason: StopReasonDto) -> StopReason {
    match reason {
        StopReasonDto::EndTurn => StopReason::EndTurn,
        StopReasonDto::Cancelled => StopReason::Cancelled,
        StopReasonDto::MaxTokens => StopReason::MaxTokens,
        StopReasonDto::MaxTurnRequests => StopReason::MaxTurnRequests,
        StopReasonDto::Refusal => StopReason::Refusal,
        StopReasonDto::Error => StopReason::Error,
    }
}

fn failure_to_dto(code: FailureCode) -> FailureCodeDto {
    match code {
        FailureCode::Invalid => FailureCodeDto::Invalid,
        FailureCode::Stale => FailureCodeDto::Stale,
        FailureCode::Unsupported => FailureCodeDto::Unsupported,
        FailureCode::Unavailable => FailureCodeDto::Unavailable,
        FailureCode::AuthenticationRequired => FailureCodeDto::AuthenticationRequired,
        FailureCode::Interrupted => FailureCodeDto::Interrupted,
        FailureCode::Conflict => FailureCodeDto::Conflict,
        FailureCode::Timeout => FailureCodeDto::Timeout,
    }
}

fn dto_to_failure(code: FailureCodeDto) -> FailureCode {
    match code {
        FailureCodeDto::Invalid => FailureCode::Invalid,
        FailureCodeDto::Stale => FailureCode::Stale,
        FailureCodeDto::Unsupported => FailureCode::Unsupported,
        FailureCodeDto::Unavailable => FailureCode::Unavailable,
        FailureCodeDto::AuthenticationRequired => FailureCode::AuthenticationRequired,
        FailureCodeDto::Interrupted => FailureCode::Interrupted,
        FailureCodeDto::Conflict => FailureCode::Conflict,
        FailureCodeDto::Timeout => FailureCode::Timeout,
    }
}

fn update_to_dto(update: &TurnUpdate) -> TurnUpdateDto {
    match update {
        TurnUpdate::Delivery { state } => TurnUpdateDto::Delivery {
            state: delivery_to_dto(*state),
        },
        TurnUpdate::Text { delta } => TurnUpdateDto::Text {
            delta: delta.clone(),
        },
        TurnUpdate::Tool {
            tool_call_id,
            title,
            status,
            output,
        } => TurnUpdateDto::Tool {
            tool_call_id: tool_call_id.as_str().to_owned(),
            title: title.clone(),
            status: tool_status_to_dto(*status),
            output: output.clone(),
        },
        TurnUpdate::Diff {
            tool_call_id,
            path,
            patch,
        } => TurnUpdateDto::Diff {
            tool_call_id: tool_call_id.as_str().to_owned(),
            path: path.clone(),
            patch: patch.clone(),
        },
        TurnUpdate::Plan { steps } => TurnUpdateDto::Plan {
            steps: steps.clone(),
        },
        TurnUpdate::Context { used, limit } => TurnUpdateDto::Context {
            used: *used,
            limit: *limit,
        },
        TurnUpdate::ChildWork {
            task_id,
            title,
            status,
        } => TurnUpdateDto::ChildWork {
            task_id: task_id.as_str().to_owned(),
            title: title.clone(),
            status: tool_status_to_dto(*status),
        },
        TurnUpdate::PermissionRequested {
            request_id,
            tool_call_id,
            action,
            target,
        } => TurnUpdateDto::PermissionRequested {
            request_id: request_id.as_str().to_owned(),
            tool_call_id: tool_call_id.as_str().to_owned(),
            action: action.clone(),
            target: target.clone(),
        },
        TurnUpdate::PermissionResolved {
            request_id,
            decision,
        } => TurnUpdateDto::PermissionResolved {
            request_id: request_id.as_str().to_owned(),
            decision: permission_to_dto(*decision),
        },
        TurnUpdate::InputRequested {
            request_id,
            prompt,
            choices,
        } => TurnUpdateDto::InputRequested {
            request_id: request_id.as_str().to_owned(),
            prompt: prompt.clone(),
            choices: choices.clone(),
        },
        TurnUpdate::InputResolved { request_id } => TurnUpdateDto::InputResolved {
            request_id: request_id.as_str().to_owned(),
        },
        TurnUpdate::Completed { reason } => TurnUpdateDto::Completed {
            reason: stop_reason_to_dto(*reason),
        },
        TurnUpdate::Failed { error } => TurnUpdateDto::Failed {
            error: failure_to_dto(*error),
        },
    }
}

fn dto_to_update(
    dto: TurnUpdateDto,
    corrupt: fn() -> PersistenceError,
) -> Result<TurnUpdate, PersistenceError> {
    match dto {
        TurnUpdateDto::Delivery { state } => Ok(TurnUpdate::Delivery {
            state: dto_to_delivery(state),
        }),
        TurnUpdateDto::Text { delta } => Ok(TurnUpdate::Text { delta }),
        TurnUpdateDto::Tool {
            tool_call_id,
            title,
            status,
            output,
        } => Ok(TurnUpdate::Tool {
            tool_call_id: ToolCallId::new(tool_call_id).map_err(|_| corrupt())?,
            title,
            status: dto_to_tool_status(status),
            output,
        }),
        TurnUpdateDto::Diff {
            tool_call_id,
            path,
            patch,
        } => Ok(TurnUpdate::Diff {
            tool_call_id: ToolCallId::new(tool_call_id).map_err(|_| corrupt())?,
            path,
            patch,
        }),
        TurnUpdateDto::Plan { steps } => Ok(TurnUpdate::Plan { steps }),
        TurnUpdateDto::Context { used, limit } => Ok(TurnUpdate::Context { used, limit }),
        TurnUpdateDto::ChildWork {
            task_id,
            title,
            status,
        } => Ok(TurnUpdate::ChildWork {
            task_id: ToolCallId::new(task_id).map_err(|_| corrupt())?,
            title,
            status: dto_to_tool_status(status),
        }),
        TurnUpdateDto::PermissionRequested {
            request_id,
            tool_call_id,
            action,
            target,
        } => Ok(TurnUpdate::PermissionRequested {
            request_id: RequestId::new(request_id).map_err(|_| corrupt())?,
            tool_call_id: ToolCallId::new(tool_call_id).map_err(|_| corrupt())?,
            action,
            target,
        }),
        TurnUpdateDto::PermissionResolved {
            request_id,
            decision,
        } => Ok(TurnUpdate::PermissionResolved {
            request_id: RequestId::new(request_id).map_err(|_| corrupt())?,
            decision: dto_to_permission(decision),
        }),
        TurnUpdateDto::InputRequested {
            request_id,
            prompt,
            choices,
        } => Ok(TurnUpdate::InputRequested {
            request_id: RequestId::new(request_id).map_err(|_| corrupt())?,
            prompt,
            choices,
        }),
        TurnUpdateDto::InputResolved { request_id } => Ok(TurnUpdate::InputResolved {
            request_id: RequestId::new(request_id).map_err(|_| corrupt())?,
        }),
        TurnUpdateDto::Completed { reason } => Ok(TurnUpdate::Completed {
            reason: dto_to_stop_reason(reason),
        }),
        TurnUpdateDto::Failed { error } => Ok(TurnUpdate::Failed {
            error: dto_to_failure(error),
        }),
    }
}
