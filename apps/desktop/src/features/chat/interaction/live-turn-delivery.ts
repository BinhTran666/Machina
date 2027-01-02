import type { AttachmentId, SendMode, TurnRef, TurnUpdate } from "../../../bindings/bindings";
import type { LiveChatAction } from "./live-session-actions";
import { formatSessionError, isUncertainDeliveryError } from "./live-session-errors";
import type { LiveComposerNotice, LiveSessionState, LiveTurnState } from "./live-session-types";
import {
  closePendingAsReceipt,
  type FoldOutcome,
  pauseQueuedItems,
  removeQueueMatch,
  replaceTurn,
  UNCONFIRMED_REASON,
} from "./live-turn-state";

function makeNotSentNotice(
  turnId: string,
  messageText: string,
  attachments: readonly AttachmentId[],
): LiveComposerNotice {
  const reason = "The host reported the message was not sent.";
  return {
    kind: "known_failure",
    failedTurnId: turnId,
    messageText,
    attachments,
    reason,
    error: null,
    retryCount: 0,
  };
}

const makeUncertainNotice = (
  uncertainTurnId: string,
  messageText: string,
  reason = UNCONFIRMED_REASON,
): LiveComposerNotice => ({ kind: "uncertain_delivery", uncertainTurnId, messageText, reason });

const pauseWithNotice = (
  state: LiveSessionState,
  isHistorical: boolean,
  notice: LiveComposerNotice,
  pauseReason: string,
): LiveSessionState => (isHistorical ? state : pauseQueuedItems({ ...state, notice }, pauseReason));

export function isSubmissionResolvedByProvider(
  turn: LiveTurnState | undefined,
  turnRef: TurnRef,
  mode: SendMode,
): boolean {
  if (!turn) return false;
  if (turn.resolvedSubmissionIds.includes(turnRef.submissionId)) return true;
  return (
    mode !== "steer" && (turn.sealed || turn.delivery !== "pending" || turn.updates.length > 0)
  );
}

export function clearUncertainNoticeForTurn(
  state: LiveSessionState,
  turnId: string,
): LiveSessionState {
  if (state.notice.kind === "uncertain_delivery" && state.notice.uncertainTurnId === turnId) {
    return { ...state, notice: { kind: "none" } };
  }
  return state;
}

export function reconcileLiveTurnActivity(
  inputState: LiveSessionState,
  turn: LiveTurnState,
  turnRef: TurnRef,
  isHistorical: boolean,
  nextStatus?: LiveTurnState["status"],
): { readonly state: LiveSessionState; readonly turn: LiveTurnState } {
  if (isHistorical) return { state: inputState, turn };
  const state: LiveSessionState = {
    ...removeQueueMatch(clearUncertainNoticeForTurn(inputState, turnRef.turnId), turnRef.turnId),
    activeTurn: turnRef,
    activeTurnSteerable: !inputState.stopPending,
  };
  const delivery = turn.delivery === "unconfirmed" ? "acknowledged" : turn.delivery;
  const waitingWithoutPending =
    (turn.status === "waiting_for_permission" || turn.status === "waiting_for_input") &&
    inputState.pending === null;
  const shouldStream =
    turn.status === "submitting" ||
    turn.status === "queued" ||
    turn.status === "uncertain_delivery" ||
    waitingWithoutPending;
  const status = nextStatus ?? (shouldStream ? "streaming" : turn.status);
  return { state, turn: { ...turn, delivery, status, error: null } };
}

export function applyDeliveryUpdate(
  inputState: LiveSessionState,
  turn: LiveTurnState,
  turnRef: TurnRef,
  delivery: Extract<TurnUpdate, { kind: "delivery" }>["state"],
  isHistorical: boolean,
): FoldOutcome {
  const matchesActive = inputState.activeTurn?.turnId === turnRef.turnId;
  const isOriginal = turnRef.submissionId === turn.turn.submissionId;
  let state = inputState;

  if (delivery === "queued") {
    const status =
      turn.status === "submitting" || turn.status === "uncertain_delivery" ? "queued" : turn.status;
    state = {
      ...clearUncertainNoticeForTurn(state, turnRef.turnId),
      queuedFollowUps: state.queuedFollowUps.map((i) =>
        i.turn?.turnId === turnRef.turnId ? { ...i, status: "queued" } : i,
      ),
    };
    return {
      state: {
        ...state,
        turns: replaceTurn(state.turns, { ...turn, delivery, status, error: null }),
      },
    };
  }

  if (delivery === "acknowledged") {
    const status =
      turn.status === "submitting" ||
      turn.status === "queued" ||
      turn.status === "uncertain_delivery"
        ? "streaming"
        : turn.status;
    state = removeQueueMatch(state, turnRef.turnId);
    if (!isHistorical) {
      state = {
        ...clearUncertainNoticeForTurn(state, turnRef.turnId),
        activeTurn: turnRef,
        activeTurnSteerable: !state.stopPending,
      };
    }
    return {
      state: {
        ...state,
        turns: replaceTurn(state.turns, { ...turn, delivery, status, error: null }),
      },
    };
  }

  const isNotSent = delivery === "notSent";
  if (!isOriginal) {
    const failedSub = turn.submissions.find((s) => s.submissionId === turnRef.submissionId);
    const messageText = failedSub?.text ?? "";
    if (state.activeTurn?.submissionId === turnRef.submissionId) {
      state = { ...state, activeTurn: turn.turn };
    }
    const notice = isNotSent
      ? makeNotSentNotice(turnRef.turnId, messageText, failedSub?.attachments ?? [])
      : makeUncertainNotice(turnRef.turnId, messageText);
    const pauseReason = isNotSent
      ? "Queue paused because a message was not sent."
      : "Queue paused because delivery outcome is uncertain.";
    state = pauseWithNotice(state, isHistorical, notice, pauseReason);
    return {
      state: { ...state, turns: replaceTurn(state.turns, turn) },
      restoredDraft: isNotSent && !isHistorical && messageText !== "" ? messageText : undefined,
    };
  }

  if (matchesActive) {
    state = { ...state, activeTurn: null, activeTurnSteerable: false, stopPending: false };
  }
  state = removeQueueMatch(state, turnRef.turnId);
  if (isNotSent) {
    const notice = makeNotSentNotice(turnRef.turnId, turn.prompt, turn.attachments);
    state = pauseWithNotice(
      state,
      isHistorical,
      notice,
      "Queue paused because a message was not sent.",
    );
    const next: LiveTurnState = { ...turn, delivery, status: "failed", sealed: true };
    return {
      state: { ...state, turns: replaceTurn(state.turns, next) },
      restoredDraft: isHistorical ? undefined : turn.prompt,
    };
  }

  const next: LiveTurnState = { ...turn, delivery, status: "uncertain_delivery", sealed: false };
  state = closePendingAsReceipt(
    { ...state, turns: replaceTurn(state.turns, next) },
    "interrupted",
    turnRef.turnId,
  );
  state = pauseWithNotice(
    state,
    isHistorical,
    makeUncertainNotice(turnRef.turnId, turn.prompt),
    "Queue paused because delivery outcome is uncertain.",
  );
  return { state };
}

export function applySubmitFailure(
  state: LiveSessionState,
  action: Extract<LiveChatAction, { type: "submit_failed" }>,
): FoldOutcome | null {
  const existing = state.turns.find((t) => t.turn.turnId === action.turn.turnId);
  if (isSubmissionResolvedByProvider(existing, action.turn, action.mode)) return null;
  const uncertain = isUncertainDeliveryError(action.error);
  const reason = formatSessionError(action.error);
  const isSteer = action.mode === "steer";
  const failedStatus: LiveTurnState["status"] = uncertain ? "uncertain_delivery" : "failed";
  const failedDelivery: LiveTurnState["delivery"] = uncertain ? "unconfirmed" : "notSent";
  const turns = isSteer
    ? state.turns
    : state.turns.map((t) =>
        t.turn.turnId === action.turn.turnId
          ? {
              ...t,
              status: failedStatus,
              delivery: failedDelivery,
              error: action.error,
              sealed: !uncertain,
            }
          : t,
      );
  const matchesActive = state.activeTurn?.turnId === action.turn.turnId;
  const activeTurn = isSteer
    ? existing && !existing.sealed && state.activeTurn?.submissionId === action.turn.submissionId
      ? existing.turn
      : state.activeTurn
    : matchesActive
      ? null
      : state.activeTurn;
  const activeTurnSteerable = activeTurn === null ? false : state.activeTurnSteerable;
  const stopPending = !isSteer && matchesActive ? false : state.stopPending;
  const notice: LiveComposerNotice = uncertain
    ? makeUncertainNotice(action.turn.turnId, action.text, reason)
    : {
        kind: "known_failure",
        failedTurnId: action.turn.turnId,
        messageText: action.text,
        attachments: action.attachments,
        reason,
        error: action.error,
        retryCount: 0,
      };
  return {
    state: pauseQueuedItems(
      { ...state, turns, activeTurn, activeTurnSteerable, stopPending, notice },
      reason,
    ),
    restoredDraft: !uncertain && action.mode !== "queue" ? action.text : undefined,
  };
}

export function applyQueueItemSubmitFailure(
  state: LiveSessionState,
  action: Extract<LiveChatAction, { type: "queue_item_submit_failed" }>,
): LiveSessionState | null {
  const queueItem = state.queuedFollowUps.find((i) => i.id === action.id);
  const turnRef = action.turn ?? queueItem?.turn ?? undefined;
  const existingTurn = turnRef
    ? state.turns.find((t) => t.turn.turnId === turnRef.turnId)
    : undefined;
  if (turnRef && isSubmissionResolvedByProvider(existingTurn, turnRef, "queue")) return null;
  if (!queueItem && !existingTurn) return null;
  const uncertain = isUncertainDeliveryError(action.error);
  const reason = formatSessionError(action.error);
  const itemText = queueItem?.text ?? existingTurn?.prompt ?? "";
  const turns = existingTurn
    ? replaceTurn(state.turns, {
        ...existingTurn,
        status: uncertain ? "uncertain_delivery" : "failed",
        delivery: uncertain ? "unconfirmed" : "notSent",
        error: action.error,
        sealed: !uncertain,
      })
    : state.turns;
  const queuedFollowUps = state.queuedFollowUps.map((item) =>
    item.id === action.id ? { ...item, status: "failed" as const, error: action.error } : item,
  );
  const notice: LiveComposerNotice = uncertain
    ? makeUncertainNotice(turnRef?.turnId ?? action.id, itemText, reason)
    : { kind: "session_failed", error: action.error, reason };
  return pauseQueuedItems({ ...state, turns, queuedFollowUps, notice }, reason);
}
