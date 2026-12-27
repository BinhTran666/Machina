import type {
  AgentEvent,
  AssistantTurnEntry,
  ConversationSessionState,
  PermissionRequest,
  ToolCallRecord,
} from "./conversation-types";
import { isSameSession } from "./session-identity";

export function sealTurn(sealed: readonly string[], turnId: string): readonly string[] {
  return sealed.includes(turnId) ? sealed : [...sealed, turnId];
}

export function rejectEvent(
  state: ConversationSessionState,
  reason: string,
): ConversationSessionState {
  return {
    ...state,
    rejectedEventCount: state.rejectedEventCount + 1,
    lastRejectedReason: reason,
  };
}

export function updateAssistantTurn(
  entries: ConversationSessionState["entries"],
  turnId: string,
  updater: (turn: AssistantTurnEntry) => AssistantTurnEntry | null,
): { readonly entries: ConversationSessionState["entries"]; readonly updated: boolean } {
  const index = entries.findIndex((e) => e.kind === "assistant_turn" && e.turnId === turnId);
  const current = index >= 0 ? entries[index] : undefined;
  if (!current || current.kind !== "assistant_turn") return { entries, updated: false };
  const next = updater(current);
  if (!next) return { entries, updated: false };
  const copy = [...entries];
  copy[index] = next;
  return { entries: copy, updated: true };
}

export function updateToolCall(
  toolCalls: readonly ToolCallRecord[],
  toolCallId: string,
  updater: (tool: ToolCallRecord) => ToolCallRecord,
): { readonly toolCalls: readonly ToolCallRecord[]; readonly updated: boolean } {
  const index = toolCalls.findIndex((tool) => tool.id === toolCallId);
  const current = index >= 0 ? toolCalls[index] : undefined;
  if (!current) return { toolCalls, updated: false };
  const copy = [...toolCalls];
  copy[index] = updater(current);
  return { toolCalls: copy, updated: true };
}

function applyPreSendEvent(
  state: ConversationSessionState,
  event: Extract<
    AgentEvent,
    { readonly type: "send_accepted" | "send_failed_known" | "send_outcome_uncertain" }
  >,
): ConversationSessionState {
  if (state.phase.kind !== "sending" || state.phase.turnId !== event.turnId) {
    return rejectEvent(state, `Event ${event.type} rejected for non-sending turn ${event.turnId}.`);
  }
  const { turnId, pendingText } = state.phase;
  if (event.type === "send_accepted") {
    return {
      ...state,
      entries: [
        ...state.entries,
        {
          kind: "user_message",
          id: `${turnId}:user`,
          turnId,
          text: pendingText,
          timestamp: event.timestamp,
        },
        {
          kind: "assistant_turn",
          id: `${turnId}:assistant`,
          turnId,
          text: "",
          toolCalls: [],
          permissionReceipts: [],
          status: "streaming",
          timestamp: event.timestamp,
          simulated: true,
        },
      ],
      phase: { kind: "streaming", turnId },
    };
  }
  if (event.type === "send_failed_known") {
    return {
      ...state,
      draft: state.draft === "" ? pendingText : state.draft,
      sealedTurnIds: sealTurn(state.sealedTurnIds, turnId),
      notice: {
        kind: "known_failure",
        failedTurnId: turnId,
        messageText: pendingText,
        reason: event.reason,
        retryCount: 0,
      },
      phase: { kind: "failed", turnId, reason: event.reason },
    };
  }
  return {
    ...state,
    sealedTurnIds: sealTurn(state.sealedTurnIds, turnId),
    notice: {
      kind: "uncertain_delivery",
      uncertainTurnId: turnId,
      messageText: pendingText,
      reason: event.reason,
    },
    phase: { kind: "uncertain_delivery", turnId, reason: event.reason },
  };
}

export function applyAgentEvent(
  state: ConversationSessionState,
  event: AgentEvent,
): ConversationSessionState {
  if (!isSameSession(state.session, event.session)) {
    return rejectEvent(state, `Event ${event.type} rejected for mismatched session.`);
  }
  if (state.sealedTurnIds.includes(event.turnId)) {
    return rejectEvent(state, `Event ${event.type} rejected for sealed turn ${event.turnId}.`);
  }
  if (
    event.type === "send_accepted" ||
    event.type === "send_failed_known" ||
    event.type === "send_outcome_uncertain"
  ) {
    return applyPreSendEvent(state, event);
  }
  if (state.phase.kind !== "streaming" || state.phase.turnId !== event.turnId) {
    return rejectEvent(
      state,
      `Event ${event.type} rejected; turn ${event.turnId} is not streaming.`,
    );
  }
  if (event.type === "permission_requested") {
    const toolCall: ToolCallRecord = {
      ...event.toolCall,
      turnId: event.turnId,
      status: "awaiting_permission",
      simulated: true,
    };
    const res = updateAssistantTurn(state.entries, event.turnId, (t) => ({
      ...t,
      status: "waiting_for_permission",
      toolCalls: [...t.toolCalls, toolCall],
    }));
    if (!res.updated) return rejectEvent(state, `Missing assistant turn for ${event.turnId}.`);
    const permission: PermissionRequest = {
      ...event.request,
      turnId: event.turnId,
      session: { worktreeId: event.session.worktreeId, sessionId: event.session.sessionId },
      simulated: true,
      resolution: { status: "pending" },
    };
    return {
      ...state,
      entries: res.entries,
      pendingPermission: permission,
      phase: {
        kind: "waiting_for_permission",
        turnId: event.turnId,
        requestId: event.request.requestId,
      },
    };
  }
  if (event.type === "assistant_chunk") {
    const res = updateAssistantTurn(state.entries, event.turnId, (t) => ({
      ...t,
      text: `${t.text}${event.delta}`,
    }));
    return res.updated
      ? { ...state, entries: res.entries }
      : rejectEvent(state, `Missing turn ${event.turnId}.`);
  }
  if (event.type === "tool_started") {
    const toolCall: ToolCallRecord = { ...event.toolCall, turnId: event.turnId, simulated: true };
    const res = updateAssistantTurn(state.entries, event.turnId, (t) => ({
      ...t,
      toolCalls: [...t.toolCalls, toolCall],
    }));
    return res.updated
      ? { ...state, entries: res.entries }
      : rejectEvent(state, `Missing turn ${event.turnId}.`);
  }
  if (event.type === "tool_output" || event.type === "tool_finished") {
    const res = updateAssistantTurn(state.entries, event.turnId, (turn) => {
      const updated = updateToolCall(turn.toolCalls, event.toolCallId, (tool) =>
        event.type === "tool_output"
          ? {
              ...tool,
              output: `${tool.output}${event.outputDelta}`,
              status: event.status ?? tool.status,
            }
          : {
              ...tool,
              status: event.status,
              output: `${tool.output}${event.outputAppend ?? ""}`,
              ...(event.durationLabel !== undefined ? { durationLabel: event.durationLabel } : {}),
            },
      );
      return updated.updated ? { ...turn, toolCalls: updated.toolCalls } : null;
    });
    return res.updated
      ? { ...state, entries: res.entries }
      : rejectEvent(state, `Missing tool ${event.toolCallId}.`);
  }
  const isError = event.stopReason === "error";
  const res = updateAssistantTurn(state.entries, event.turnId, (turn) => ({
    ...turn,
    status: isError ? "failed" : "completed",
    stopReason: event.stopReason,
    ...(event.errorMessage !== undefined ? { errorMessage: event.errorMessage } : {}),
  }));
  if (!res.updated) return rejectEvent(state, `Missing assistant turn for ${event.turnId}.`);
  return {
    ...state,
    entries: res.entries,
    sealedTurnIds: sealTurn(state.sealedTurnIds, event.turnId),
    phase: isError
      ? {
          kind: "failed",
          turnId: event.turnId,
          reason: event.errorMessage ?? "Simulated turn ended with an error.",
        }
      : { kind: "completed", turnId: event.turnId },
  };
}
