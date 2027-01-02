import type { RequestId, ToolStatus, TurnRef, TurnUpdate } from "../../../bindings/bindings";
import {
  formatSessionError,
  formatStopReason,
  isUncertainDeliveryError,
} from "./live-session-errors";
import type { LiveSessionState, LiveTurnState } from "./live-session-types";
import {
  applyDeliveryUpdate,
  clearUncertainNoticeForTurn,
  reconcileLiveTurnActivity,
} from "./live-turn-delivery";
import {
  closePendingAsReceipt,
  createEmptyTurn,
  decisionStatus,
  type FoldOutcome,
  type HistoricalRequest,
  pauseQueuedItems,
  receiptFromRequest,
  recordTurnIdentities,
  rejectLiveEvent,
  removeQueueMatch,
  replaceTurn,
} from "./live-turn-state";

const TERMINAL_TOOL_STATUS = new Set<ToolStatus>(["completed", "denied", "failed", "cancelled"]);

function findRequestSummary(
  turn: LiveTurnState,
  requestId: RequestId,
  kind: "permissionRequested" | "inputRequested",
): HistoricalRequest["request"] | null {
  for (let i = turn.updates.length - 1; i >= 0; i -= 1) {
    const update = turn.updates[i];
    if (update?.kind === kind && update.requestId === requestId) return update;
  }
  return null;
}

function applyTerminalTurnUpdate(
  inputState: LiveSessionState,
  turn: LiveTurnState,
  turnRef: TurnRef,
  update: Extract<TurnUpdate, { kind: "completed" | "failed" }>,
  isHistorical: boolean,
): FoldOutcome {
  const matchesActive = inputState.activeTurn?.turnId === turnRef.turnId;
  const isCompleted = update.kind === "completed";
  const uncertain = !isCompleted && isUncertainDeliveryError(update.error);
  const status: LiveTurnState["status"] = isCompleted
    ? update.reason === "cancelled"
      ? "cancelled"
      : update.reason === "error" || update.reason === "refusal"
        ? "failed"
        : "completed"
    : uncertain
      ? "uncertain_delivery"
      : "failed";
  const nextTurn: LiveTurnState = isCompleted
    ? {
        ...turn,
        status,
        stopReason: update.reason,
        delivery: turn.delivery === "unconfirmed" ? "acknowledged" : turn.delivery,
        error: null,
        sealed: true,
      }
    : { ...turn, status, error: update.error, sealed: true };
  const closeStatus = isCompleted
    ? update.reason === "cancelled"
      ? "cancelled"
      : "expired"
    : update.error === "timeout" || update.error === "stale"
      ? "expired"
      : "interrupted";
  let state = closePendingAsReceipt(
    { ...inputState, turns: replaceTurn(inputState.turns, nextTurn) },
    closeStatus,
    turnRef.turnId,
  );
  state = removeQueueMatch(state, turnRef.turnId);
  if (isCompleted) state = clearUncertainNoticeForTurn(state, turnRef.turnId);
  if (matchesActive) {
    state = { ...state, activeTurn: null, activeTurnSteerable: false, stopPending: false };
  }
  if (isHistorical) return { state };
  if (isCompleted && update.reason !== "cancelled" && update.reason !== "error") return { state };
  const reason = isCompleted
    ? update.reason === "cancelled"
      ? "Turn was cancelled."
      : formatStopReason(update.reason)
    : formatSessionError(update.error);
  const pauseReason = isCompleted
    ? update.reason === "cancelled"
      ? "Queue paused after cancellation."
      : "Queue paused after turn error."
    : reason;
  const notice = isCompleted
    ? update.reason === "cancelled"
      ? { kind: "cancelled" as const, turnId: turnRef.turnId, reason }
      : { kind: "session_failed" as const, error: "unavailable" as const, reason }
    : uncertain
      ? {
          kind: "uncertain_delivery" as const,
          uncertainTurnId: turnRef.turnId,
          messageText: turn.prompt,
          reason,
        }
      : { kind: "session_failed" as const, error: update.error, reason };
  return { state: pauseQueuedItems({ ...state, notice }, pauseReason) };
}

export function applyTurnUpdate(
  inputState: LiveSessionState,
  turnRef: TurnRef,
  update: TurnUpdate,
  options: { readonly isHistorical: boolean; readonly inputAnswer?: string | undefined },
): FoldOutcome {
  const existing = inputState.turns.find((item) => item.turn.turnId === turnRef.turnId);
  const reconcileUncertain =
    !options.isHistorical &&
    existing?.status === "uncertain_delivery" &&
    existing.delivery === "unconfirmed" &&
    existing.turn.submissionId === turnRef.submissionId;
  if (existing?.sealed && !reconcileUncertain) {
    return rejectLiveEvent(
      recordTurnIdentities(inputState, turnRef),
      "Event rejected for sealed turn.",
    );
  }
  let state = recordTurnIdentities(inputState, turnRef);
  const base = existing ?? createEmptyTurn(turnRef, "send", "", [], "streaming");
  const resolvedSubmissionIds = base.resolvedSubmissionIds.includes(turnRef.submissionId)
    ? base.resolvedSubmissionIds
    : [...base.resolvedSubmissionIds, turnRef.submissionId];
  let turn: LiveTurnState = {
    ...base,
    ...(reconcileUncertain ? { sealed: false } : {}),
    latestSubmissionId: turnRef.submissionId,
    resolvedSubmissionIds,
    updates: [...base.updates, update],
  };

  if (
    update.kind !== "delivery" &&
    update.kind !== "completed" &&
    update.kind !== "failed" &&
    update.kind !== "permissionRequested" &&
    update.kind !== "inputRequested"
  ) {
    const rec = reconcileLiveTurnActivity(state, turn, turnRef, options.isHistorical);
    state = rec.state;
    turn = rec.turn;
  }

  switch (update.kind) {
    case "delivery":
      return applyDeliveryUpdate(state, turn, turnRef, update.state, options.isHistorical);
    case "completed":
    case "failed":
      return applyTerminalTurnUpdate(state, turn, turnRef, update, options.isHistorical);
    case "text": {
      const streaming =
        options.isHistorical && (turn.status === "submitting" || turn.status === "queued")
          ? "streaming"
          : turn.status;
      turn = { ...turn, text: `${turn.text}${update.delta}`, status: streaming };
      break;
    }
    case "tool": {
      const idx = turn.tools.findIndex((t) => t.toolCallId === update.toolCallId);
      const prev = idx >= 0 ? turn.tools[idx] : undefined;
      if (
        prev &&
        TERMINAL_TOOL_STATUS.has(prev.status) &&
        !TERMINAL_TOOL_STATUS.has(update.status)
      ) {
        break;
      }
      const next = {
        toolCallId: update.toolCallId,
        title: update.title,
        status: update.status,
        output: update.output,
      };
      turn = {
        ...turn,
        tools: idx < 0 ? [...turn.tools, next] : turn.tools.map((t, i) => (i === idx ? next : t)),
      };
      break;
    }
    case "diff": {
      const idx = turn.diffs.findIndex(
        (d) => d.toolCallId === update.toolCallId && d.path === update.path,
      );
      const next = { toolCallId: update.toolCallId, path: update.path, patch: update.patch };
      turn = {
        ...turn,
        diffs: idx < 0 ? [...turn.diffs, next] : turn.diffs.map((d, i) => (i === idx ? next : d)),
      };
      break;
    }
    case "plan":
      turn = { ...turn, plan: update.steps };
      break;
    case "context":
      turn = { ...turn, context: { used: update.used, limit: update.limit } };
      break;
    case "childWork": {
      const idx = turn.childWork.findIndex((c) => c.taskId === update.taskId);
      const next = { taskId: update.taskId, title: update.title, status: update.status };
      turn = {
        ...turn,
        childWork:
          idx < 0
            ? [...turn.childWork, next]
            : turn.childWork.map((c, i) => (i === idx ? next : c)),
      };
      break;
    }
    case "permissionRequested":
    case "inputRequested": {
      const allowed =
        update.kind === "permissionRequested"
          ? state.capabilities.permissions
          : state.capabilities.input;
      const waitStatus =
        update.kind === "permissionRequested" ? "waiting_for_permission" : "waiting_for_input";
      if (!options.isHistorical) {
        if (!allowed) {
          return rejectLiveEvent(state, "Request ignored because capability is disabled.");
        }
        const rec = reconcileLiveTurnActivity(state, turn, turnRef, false, waitStatus);
        state = closePendingAsReceipt(
          { ...rec.state, turns: replaceTurn(rec.state.turns, rec.turn) },
          "superseded",
        );
        return {
          state: { ...state, pending: { turn: turnRef, request: update, submitting: false } },
        };
      }
      turn = { ...turn, status: waitStatus };
      break;
    }
    case "permissionResolved": {
      const req = findRequestSummary(turn, update.requestId, "permissionRequested");
      const status = decisionStatus(update.decision);
      const receipt = req
        ? receiptFromRequest(turnRef, req, status, { decision: update.decision })
        : {
            requestId: update.requestId,
            turn: turnRef,
            requestKind: "permission" as const,
            summary: update.requestId,
            status,
            decision: update.decision,
          };
      turn = { ...turn, status: "streaming", receipts: [...turn.receipts, receipt] };
      if (state.pending?.request.requestId === update.requestId) {
        state = { ...state, pending: null };
      }
      break;
    }
    case "inputResolved": {
      const req = findRequestSummary(turn, update.requestId, "inputRequested");
      const extra = options.inputAnswer !== undefined ? { answer: options.inputAnswer } : undefined;
      const receipt = req
        ? receiptFromRequest(turnRef, req, "answered", extra)
        : {
            requestId: update.requestId,
            turn: turnRef,
            requestKind: "input" as const,
            summary: update.requestId,
            status: "answered" as const,
            ...extra,
          };
      turn = { ...turn, status: "streaming", receipts: [...turn.receipts, receipt] };
      if (state.pending?.request.requestId === update.requestId) {
        state = { ...state, pending: null };
      }
      break;
    }
  }
  return { state: { ...state, turns: replaceTurn(state.turns, turn) } };
}
