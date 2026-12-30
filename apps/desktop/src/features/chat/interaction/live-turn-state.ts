import type {
  AttachmentId,
  ModelOption,
  PermissionDecision,
  SendMode,
  SessionScope,
  TurnRef,
  TurnUpdate,
} from "../../../bindings/bindings";
import { EMPTY_CAPABILITIES } from "./live-session-errors";
import type {
  LiveDecisionReceipt,
  LiveDecisionReceiptStatus,
  LivePendingRequest,
  LiveSessionState,
  LiveTurnState,
} from "./live-session-types";

export const UNCONFIRMED_REASON = "No delivery confirmation was recorded before disconnection.";

export type FoldOutcome = {
  readonly state: LiveSessionState;
  readonly restoredDraft?: string | undefined;
};

export type HistoricalRequest = {
  readonly turn: TurnRef;
  readonly request: Extract<TurnUpdate, { kind: "permissionRequested" | "inputRequested" }>;
};

export function createEmptyTurn(
  turn: TurnRef,
  mode: SendMode,
  prompt: string,
  attachments: readonly AttachmentId[],
  status: LiveTurnState["status"],
): LiveTurnState {
  return {
    turn,
    latestSubmissionId: turn.submissionId,
    prompt,
    attachments,
    mode,
    updates: [],
    text: "",
    tools: [],
    diffs: [],
    plan: [],
    context: null,
    childWork: [],
    receipts: [],
    delivery: "pending",
    status,
    stopReason: null,
    error: null,
    sealed: false,
  };
}

export function createEmptyLiveSession(
  scope: SessionScope,
  modelOptions: readonly ModelOption[] = [],
): LiveSessionState {
  return {
    scope,
    connectionStatus: "idle",
    capabilities: EMPTY_CAPABILITIES,
    model: null,
    modelOptions,
    lastEventSequence: 0,
    journalOffset: 0,
    seenTurnIds: [],
    seenSubmissionIds: [],
    resyncRequired: false,
    turns: [],
    activeTurn: null,
    pending: null,
    queuedFollowUps: [],
    queuePaused: false,
    queuePauseReason: null,
    stopPending: false,
    notice: { kind: "none" },
    sessionError: null,
    rejectedEventCount: 0,
    lastRejectedReason: null,
  };
}

export function decisionStatus(decision: PermissionDecision): LiveDecisionReceiptStatus {
  switch (decision) {
    case "allowOnce":
      return "allowed";
    case "deny":
      return "denied";
    case "dismiss":
      return "dismissed";
  }
}

export function receiptFromRequest(
  turn: TurnRef,
  request: HistoricalRequest["request"],
  status: LiveDecisionReceiptStatus,
  extra?: { readonly decision?: PermissionDecision; readonly answer?: string },
): LiveDecisionReceipt {
  return {
    requestId: request.requestId,
    turn,
    requestKind: request.kind === "permissionRequested" ? "permission" : "input",
    summary:
      request.kind === "permissionRequested"
        ? `${request.action}: ${request.target}`
        : request.prompt,
    status,
    ...(extra?.decision !== undefined ? { decision: extra.decision } : {}),
    ...(extra?.answer !== undefined ? { answer: extra.answer } : {}),
  };
}

export function recordTurnIdentities(state: LiveSessionState, turn: TurnRef): LiveSessionState {
  const hasTurn = state.seenTurnIds.includes(turn.turnId);
  const hasSub = state.seenSubmissionIds.includes(turn.submissionId);
  if (hasTurn && hasSub) return state;
  return {
    ...state,
    seenTurnIds: hasTurn ? state.seenTurnIds : [...state.seenTurnIds, turn.turnId],
    seenSubmissionIds: hasSub
      ? state.seenSubmissionIds
      : [...state.seenSubmissionIds, turn.submissionId],
  };
}

export function replaceTurn(
  turns: readonly LiveTurnState[],
  next: LiveTurnState,
): readonly LiveTurnState[] {
  const index = turns.findIndex((item) => item.turn.turnId === next.turn.turnId);
  if (index < 0) return [...turns, next];
  const copy = [...turns];
  copy[index] = next;
  return copy;
}

export function appendReceipt(
  state: LiveSessionState,
  receipt: LiveDecisionReceipt,
): LiveSessionState {
  const turn = state.turns.find((item) => item.turn.turnId === receipt.turn.turnId);
  if (!turn) return state;
  if (turn.receipts.some((r) => r.requestId === receipt.requestId && r.status === receipt.status)) {
    return state;
  }
  return {
    ...state,
    turns: replaceTurn(state.turns, { ...turn, receipts: [...turn.receipts, receipt] }),
  };
}

export function closePendingAsReceipt(
  state: LiveSessionState,
  status: LiveDecisionReceiptStatus,
  turnIdFilter?: string,
): LiveSessionState {
  const pending: LivePendingRequest | null = state.pending;
  if (!pending) return state;
  if (turnIdFilter !== undefined && pending.turn.turnId !== turnIdFilter) return state;
  return appendReceipt(
    { ...state, pending: null },
    receiptFromRequest(pending.turn, pending.request, status),
  );
}

export function pauseQueuedItems(state: LiveSessionState, reason: string): LiveSessionState {
  if (state.queuedFollowUps.length === 0) return state;
  return {
    ...state,
    queuePaused: true,
    queuePauseReason: reason,
    queuedFollowUps: state.queuedFollowUps.map((item) =>
      item.status === "waiting" || item.status === "submitting" || item.status === "queued"
        ? { ...item, status: "paused" }
        : item,
    ),
  };
}

export function removeQueueMatch(state: LiveSessionState, turnId: string): LiveSessionState {
  if (!state.queuedFollowUps.some((item) => item.turn?.turnId === turnId)) return state;
  return {
    ...state,
    queuedFollowUps: state.queuedFollowUps.filter((item) => item.turn?.turnId !== turnId),
  };
}

export function rejectLiveEvent(state: LiveSessionState, reason: string): FoldOutcome {
  return {
    state: {
      ...state,
      rejectedEventCount: state.rejectedEventCount + 1,
      lastRejectedReason: reason,
    },
  };
}

export function applyDeliveryUpdate(
  inputState: LiveSessionState,
  turn: LiveTurnState,
  turnRef: TurnRef,
  delivery: Extract<TurnUpdate, { kind: "delivery" }>["state"],
  isHistorical: boolean,
): FoldOutcome {
  const matchesActive = inputState.activeTurn?.turnId === turnRef.turnId;
  let state = inputState;
  if (delivery === "queued") {
    const status = turn.status === "submitting" ? "queued" : turn.status;
    state = {
      ...state,
      queuedFollowUps: state.queuedFollowUps.map((i) =>
        i.turn?.turnId === turnRef.turnId ? { ...i, status: "queued" } : i,
      ),
    };
    return { state: { ...state, turns: replaceTurn(state.turns, { ...turn, delivery, status }) } };
  }
  if (delivery === "acknowledged") {
    const status =
      turn.status === "submitting" || turn.status === "queued" ? "streaming" : turn.status;
    state = removeQueueMatch(state, turnRef.turnId);
    return { state: { ...state, turns: replaceTurn(state.turns, { ...turn, delivery, status }) } };
  }
  if (delivery === "notSent") {
    if (matchesActive) state = { ...state, activeTurn: null, stopPending: false };
    if (!isHistorical) {
      state = pauseQueuedItems(
        {
          ...state,
          notice: {
            kind: "known_failure",
            failedTurnId: turnRef.turnId,
            messageText: turn.prompt,
            attachments: turn.attachments,
            reason: "The host reported the message was not sent.",
            error: null,
            retryCount: 0,
          },
        },
        "Queue paused because a message was not sent.",
      );
    }
    const next: LiveTurnState = { ...turn, delivery, status: "failed", sealed: true };
    return {
      state: { ...state, turns: replaceTurn(state.turns, next) },
      restoredDraft: isHistorical ? undefined : turn.prompt,
    };
  }
  const next: LiveTurnState = { ...turn, delivery, status: "uncertain_delivery", sealed: true };
  if (matchesActive) state = { ...state, activeTurn: null, stopPending: false };
  state = closePendingAsReceipt(
    { ...state, turns: replaceTurn(state.turns, next) },
    "interrupted",
    turnRef.turnId,
  );
  if (!isHistorical) {
    state = pauseQueuedItems(
      {
        ...state,
        notice: {
          kind: "uncertain_delivery",
          uncertainTurnId: turnRef.turnId,
          messageText: turn.prompt,
          reason: UNCONFIRMED_REASON,
        },
      },
      "Queue paused because delivery outcome is uncertain.",
    );
  }
  return { state };
}
