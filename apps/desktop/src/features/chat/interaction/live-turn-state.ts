import type {
  AttachmentId,
  CommandFrame,
  ModelOption,
  PermissionDecision,
  SendMode,
  SessionScope,
  TurnRef,
  TurnUpdate,
} from "../../../bindings/bindings";
import type { ChatReply } from "../session-contract";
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
    submissions: [{ submissionId: turn.submissionId, mode, text: prompt, attachments }],
    resolvedSubmissionIds: [],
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
    lastHostSnapshotSequence: 0,
    resumeCursor: 0,
    sessionEstablished: false,
    journalOffset: 0,
    seenTurnIds: [],
    seenSubmissionIds: [],
    resyncRequired: false,
    canResync: false,
    turns: [],
    activeTurn: null,
    activeTurnSteerable: false,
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

export function matchesPending(state: LiveSessionState, reply: ChatReply): boolean {
  return (
    state.pending !== null &&
    state.pending.request.requestId === reply.command.requestId &&
    state.pending.turn.turnId === reply.command.turn.turnId
  );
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

export function recordSnapshotSubmit(
  state: LiveSessionState,
  cmd: Extract<CommandFrame["command"], { kind: "submit" }>,
): LiveSessionState {
  const existing = state.turns.find((t) => t.turn.turnId === cmd.turn.turnId);
  if (!existing) {
    const created = createEmptyTurn(cmd.turn, cmd.mode, cmd.text, cmd.attachments, "submitting");
    return { ...state, turns: [...state.turns, created] };
  }
  const { submissionId } = cmd.turn;
  const sub = { submissionId, mode: cmd.mode, text: cmd.text, attachments: cmd.attachments };
  const hasSub = existing.submissions.some((s) => s.submissionId === submissionId);
  const submissions = hasSub ? existing.submissions : [...existing.submissions, sub];
  const updated =
    existing.prompt === "" && cmd.mode === "send"
      ? { ...existing, prompt: cmd.text, attachments: cmd.attachments, submissions }
      : cmd.mode === "steer"
        ? { ...existing, latestSubmissionId: submissionId, submissions }
        : null;
  return updated ? { ...state, turns: replaceTurn(state.turns, updated) } : state;
}

export function transferUnsentFollowUps(
  prevState: LiveSessionState | undefined,
  target: LiveSessionState,
): { readonly prev: LiveSessionState | undefined; readonly next: LiveSessionState } {
  const unsent = prevState?.queuedFollowUps.filter((item) => item.turn === null) ?? [];
  if (!prevState || unsent.length === 0) return { prev: prevState, next: target };
  const existingIds = new Set(target.queuedFollowUps.map((item) => item.id));
  const transferred = unsent
    .filter((item) => !existingIds.has(item.id))
    .map((item) => ({ ...item, status: "paused" as const, error: null }));
  const prev: LiveSessionState = {
    ...prevState,
    queuedFollowUps: prevState.queuedFollowUps.filter((item) => item.turn !== null),
  };
  if (transferred.length === 0) return { prev, next: target };
  const queuePauseReason =
    target.queuePauseReason ??
    prevState.queuePauseReason ??
    "Queue paused after reconnecting to a new attempt.";
  return {
    prev,
    next: {
      ...target,
      queuedFollowUps: [...target.queuedFollowUps, ...transferred],
      queuePaused: true,
      queuePauseReason,
    },
  };
}

export function carryOverUnsentFollowUps(
  existingState: LiveSessionState | undefined,
  folded: LiveSessionState,
): LiveSessionState {
  const unsent = existingState?.queuedFollowUps.filter((item) => item.turn === null) ?? [];
  if (unsent.length === 0) return folded;
  const existingIds = new Set(folded.queuedFollowUps.map((item) => item.id));
  const shouldPause =
    existingState?.queuePaused === true || folded.notice.kind === "uncertain_delivery";
  const carried = unsent
    .filter((item) => !existingIds.has(item.id))
    .map((item) =>
      shouldPause && item.status === "waiting" ? { ...item, status: "paused" as const } : item,
    );
  const queuePauseReason = shouldPause
    ? (existingState?.queuePauseReason ?? folded.queuePauseReason ?? UNCONFIRMED_REASON)
    : folded.queuePauseReason;
  return {
    ...folded,
    queuedFollowUps: [...folded.queuedFollowUps, ...carried],
    queuePaused: shouldPause || folded.queuePaused,
    queuePauseReason,
  };
}
