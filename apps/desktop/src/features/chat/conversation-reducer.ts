import {
  applyAgentEvent,
  rejectEvent,
  sealTurn,
  updateAssistantTurn,
  updateToolCall,
} from "./agent-event-reducer";
import type {
  ChatAction,
  ChatStoreState,
  ConversationSessionState,
  PermissionDecision,
  PermissionRequest,
  SessionPhase,
} from "./conversation-types";
import { isBlankMessage } from "./keyboard-submission";
import { isSameSession, toSessionKey } from "./session-identity";
import type { ChatSessionRef } from "./session-identity";

type ActivePhase = Extract<
  SessionPhase,
  { readonly kind: "sending" | "streaming" | "waiting_for_permission" }
>;
const IN_FLIGHT_TOOLS = new Set(["pending", "awaiting_permission", "running"]);
const HOST_DISCONNECT_SEND_REASON = "Host disconnected before simulated send confirmation arrived.";
const DECISION_OUTCOMES: Readonly<
  Record<
    Exclude<PermissionDecision, "allow_once">,
    {
      readonly status: "denied" | "dismissed";
      readonly stopReason: "permission_denied" | "permission_dismissed";
      readonly message: string;
    }
  >
> = {
  deny: {
    status: "denied",
    stopReason: "permission_denied",
    message: "\n\nSimulated permission denied. The requested action was not run.",
  },
  dismiss: {
    status: "dismissed",
    stopReason: "permission_dismissed",
    message: "\n\nSimulated permission dismissed. The requested action was not run.",
  },
};

export function isTurnActive(phase: SessionPhase): phase is ActivePhase {
  return (
    phase.kind === "sending" ||
    phase.kind === "streaming" ||
    phase.kind === "waiting_for_permission"
  );
}

export function createEmptySessionState(session: ChatSessionRef): ConversationSessionState {
  return {
    session: { worktreeId: session.worktreeId, sessionId: session.sessionId },
    draft: "",
    phase: { kind: "idle" },
    entries: [],
    pendingPermission: null,
    notice: { kind: "none" },
    sealedTurnIds: [],
    rejectedEventCount: 0,
    lastRejectedReason: null,
  };
}

export function createChatStore(
  initialSessions: readonly ConversationSessionState[] = [],
): ChatStoreState {
  const sessions: Record<string, ConversationSessionState> = {};
  for (const state of initialSessions) sessions[toSessionKey(state.session)] = state;
  return { sessions, nextSequence: 1 };
}

export function selectSessionState(
  store: ChatStoreState,
  session: ChatSessionRef,
): ConversationSessionState {
  return store.sessions[toSessionKey(session)] ?? createEmptySessionState(session);
}

function withSession(
  store: ChatStoreState,
  session: ChatSessionRef,
  next: ConversationSessionState,
  nextSequence = store.nextSequence,
): ChatStoreState {
  const key = toSessionKey(session);
  if (store.sessions[key] === next && nextSequence === store.nextSequence) return store;
  return { sessions: { ...store.sessions, [key]: next }, nextSequence };
}

function applyCancelTurn(
  state: ConversationSessionState,
  timestamp: string,
): ConversationSessionState {
  if (!isTurnActive(state.phase)) return state;
  const turnId = state.phase.turnId;
  const sealedTurnIds = sealTurn(state.sealedTurnIds, turnId);
  if (state.phase.kind === "sending") {
    const draft = state.draft === "" ? state.phase.pendingText : state.draft;
    return { ...state, draft, sealedTurnIds, phase: { kind: "cancelled", turnId } };
  }
  const cancelledPermission: PermissionRequest | null =
    state.pendingPermission !== null && state.pendingPermission.turnId === turnId
      ? { ...state.pendingPermission, resolution: { status: "cancelled", decidedAt: timestamp } }
      : null;
  const res = updateAssistantTurn(state.entries, turnId, (turn) => ({
    ...turn,
    status: "cancelled",
    stopReason: "cancelled",
    toolCalls: turn.toolCalls.map((t) =>
      IN_FLIGHT_TOOLS.has(t.status) ? { ...t, status: "cancelled" } : t,
    ),
    permissionReceipts: cancelledPermission
      ? [...turn.permissionReceipts, cancelledPermission]
      : turn.permissionReceipts,
  }));
  return {
    ...state,
    entries: res.entries,
    pendingPermission: null,
    sealedTurnIds,
    phase: { kind: "cancelled", turnId },
  };
}

function applyPermissionDecision(
  state: ConversationSessionState,
  action: Extract<ChatAction, { readonly type: "decide_permission" }>,
): ConversationSessionState {
  const pending = state.pendingPermission;
  if (state.phase.kind !== "waiting_for_permission") {
    return rejectEvent(state, `Permission decision rejected while phase is ${state.phase.kind}.`);
  }
  if (!pending) {
    return rejectEvent(state, "Permission decision rejected because no request is pending.");
  }
  if (pending.requestId !== action.requestId || state.phase.requestId !== action.requestId) {
    return rejectEvent(
      state,
      `Permission decision rejected for stale request ${action.requestId}.`,
    );
  }
  if (pending.turnId !== state.phase.turnId) {
    return rejectEvent(
      state,
      `Permission decision rejected for mismatched turn ${pending.turnId}.`,
    );
  }
  if (!isSameSession(pending.session, action.session)) {
    return rejectEvent(state, "Permission decision rejected for mismatched session.");
  }
  if (pending.resolution.status !== "pending") {
    return rejectEvent(
      state,
      `Permission decision rejected; already ${pending.resolution.status}.`,
    );
  }

  const turnId = pending.turnId;
  const allow = action.decision === "allow_once";
  const outcome = allow ? null : DECISION_OUTCOMES[action.decision];
  const receipt: PermissionRequest = {
    ...pending,
    resolution: { status: outcome ? outcome.status : "allowed", decidedAt: action.timestamp },
  };
  const res = updateAssistantTurn(state.entries, turnId, (turn) => ({
    ...turn,
    text: outcome ? `${turn.text}${outcome.message}` : turn.text,
    status: outcome ? "completed" : "streaming",
    ...(outcome ? { stopReason: outcome.stopReason } : {}),
    toolCalls: updateToolCall(turn.toolCalls, pending.toolCallId, (t) => ({
      ...t,
      status: outcome ? outcome.status : "running",
    })).toolCalls,
    permissionReceipts: [...turn.permissionReceipts, receipt],
  }));
  return {
    ...state,
    entries: res.entries,
    pendingPermission: null,
    ...(outcome ? { sealedTurnIds: sealTurn(state.sealedTurnIds, turnId) } : {}),
    phase: outcome ? { kind: "completed", turnId } : { kind: "streaming", turnId },
  };
}

function applyHostDisconnect(
  state: ConversationSessionState,
  timestamp: string,
  reason?: string | undefined,
): ConversationSessionState {
  if (!isTurnActive(state.phase)) return state;
  if (state.phase.kind === "sending") {
    const { turnId, pendingText } = state.phase;
    const why = reason ?? HOST_DISCONNECT_SEND_REASON;
    return {
      ...state,
      sealedTurnIds: sealTurn(state.sealedTurnIds, turnId),
      notice: {
        kind: "uncertain_delivery",
        uncertainTurnId: turnId,
        messageText: pendingText,
        reason: why,
      },
      phase: { kind: "uncertain_delivery", turnId, reason: why },
    };
  }
  return applyCancelTurn(state, timestamp);
}

export function reduceChatStore(store: ChatStoreState, action: ChatAction): ChatStoreState {
  if (action.type === "apply_agent_event") {
    return withSession(
      store,
      action.event.session,
      applyAgentEvent(selectSessionState(store, action.event.session), action.event),
    );
  }
  if (action.type === "interrupt_sessions") {
    let nextSessions: Record<string, ConversationSessionState> | null = null;
    for (const session of action.sessions) {
      const key = toSessionKey(session);
      const current = (nextSessions ?? store.sessions)[key];
      if (!current) continue;
      const updated = applyHostDisconnect(current, action.timestamp, action.reason);
      if (updated === current) continue;
      nextSessions ??= { ...store.sessions };
      nextSessions[key] = updated;
    }
    return nextSessions ? { sessions: nextSessions, nextSequence: store.nextSequence } : store;
  }
  const state = selectSessionState(store, action.session);
  switch (action.type) {
    case "set_draft":
      return state.draft === action.draft
        ? store
        : withSession(store, action.session, { ...state, draft: action.draft });
    case "submit_draft": {
      if (isBlankMessage(state.draft) || isTurnActive(state.phase)) return store;
      const turnId = `turn_${store.nextSequence}`;
      const next = {
        ...state,
        draft: "",
        notice: { kind: "none" as const },
        phase: { kind: "sending" as const, turnId, pendingText: state.draft },
      };
      return withSession(store, action.session, next, store.nextSequence + 1);
    }
    case "retry_known_failure": {
      const { notice, phase } = state;
      if (notice.kind !== "known_failure" || phase.kind !== "failed") return store;
      const source = action.source ?? "current_draft";
      const outgoingText = source === "original" ? notice.messageText : state.draft;
      if (source === "current_draft" && isBlankMessage(state.draft)) return store;
      const draft =
        source === "current_draft" || state.draft === notice.messageText ? "" : state.draft;
      const turnId = `turn_${store.nextSequence}`;
      const next = {
        ...state,
        draft,
        notice: { kind: "none" as const },
        phase: { kind: "sending" as const, turnId, pendingText: outgoingText },
      };
      return withSession(store, action.session, next, store.nextSequence + 1);
    }
    case "dismiss_notice":
      return state.notice.kind === "none"
        ? store
        : withSession(store, action.session, { ...state, notice: { kind: "none" } });
    case "restore_uncertain_draft": {
      if (state.notice.kind !== "uncertain_delivery") return store;
      const msg = state.notice.messageText;
      const draft = isBlankMessage(state.draft)
        ? msg
        : state.draft.includes(msg)
          ? state.draft
          : `${state.draft}\n\n${msg}`;
      return withSession(store, action.session, { ...state, draft, notice: { kind: "none" } });
    }
    case "cancel_turn":
      return withSession(store, action.session, applyCancelTurn(state, action.timestamp));
    case "decide_permission":
      return withSession(store, action.session, applyPermissionDecision(state, action));
    case "reset_session":
      return withSession(
        store,
        action.session,
        action.initialState ?? createEmptySessionState(action.session),
      );
  }
}
