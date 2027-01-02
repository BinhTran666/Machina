import type { HostSessionSnapshot } from "../../../bindings/bindings";
import { isSameSession } from "../session-identity";
import type { LiveSessionState, LiveTurnState } from "./live-session-types";
import { clearUncertainNoticeForTurn } from "./live-turn-delivery";
import {
  recordTurnIdentities,
  rejectLiveEvent,
  removeQueueMatch,
  replaceTurn,
} from "./live-turn-state";

function isSealedTerminalTurn(turn: LiveTurnState | undefined): boolean {
  return turn !== undefined && turn.sealed && turn.status !== "uncertain_delivery";
}

function updateTurnForSnapshot(
  existing: LiveTurnState,
  phase: NonNullable<HostSessionSnapshot["activeTurn"]>["state"],
): LiveTurnState {
  if (phase === "running") {
    return {
      ...existing,
      delivery:
        existing.delivery === "unconfirmed" || existing.delivery === "pending"
          ? "acknowledged"
          : existing.delivery,
      status: "streaming",
      sealed: false,
      error: null,
    };
  }
  const waitingCleared =
    existing.status === "waiting_for_permission" || existing.status === "waiting_for_input";
  if (phase === "awaitingAck") {
    return {
      ...existing,
      sealed: false,
      status: waitingCleared ? "submitting" : existing.status,
    };
  }
  return {
    ...existing,
    sealed: false,
    status: waitingCleared ? "streaming" : existing.status,
  };
}

/**
 * Applies a read-only daemon snapshot on live reattach without inventing
 * ownership, advancing delivered event sequence, or restoring pending prompts.
 */
export function applyHostSnapshot(
  inputState: LiveSessionState,
  snapshot: HostSessionSnapshot,
): LiveSessionState {
  if (!isSameSession(snapshot.scope, inputState.scope)) {
    return rejectLiveEvent(inputState, "Host snapshot rejected for mismatched session scope.")
      .state;
  }
  if (
    snapshot.sequence < inputState.lastEventSequence ||
    snapshot.sequence < inputState.lastHostSnapshotSequence
  ) {
    return rejectLiveEvent(
      inputState,
      "Stale host snapshot ignored because newer live state was already applied.",
    ).state;
  }

  let state: LiveSessionState = {
    ...inputState,
    capabilities: snapshot.capabilities,
    model: snapshot.model,
    sessionEstablished: true,
    lastHostSnapshotSequence: Math.max(inputState.lastHostSnapshotSequence, snapshot.sequence),
  };

  if (snapshot.activeTurn === null) {
    if (state.activeTurn === null) {
      return { ...state, activeTurn: null, activeTurnSteerable: false, stopPending: false };
    }
    return state;
  }

  const { turn, state: phase } = snapshot.activeTurn;
  const existing = state.turns.find((t) => t.turn.turnId === turn.turnId);
  if (isSealedTerminalTurn(existing)) {
    return rejectLiveEvent(inputState, "Host snapshot rejected for already-sealed turn.").state;
  }
  if (
    existing?.status === "uncertain_delivery" &&
    existing.turn.submissionId !== turn.submissionId
  ) {
    return rejectLiveEvent(inputState, "Host snapshot rejected for mismatched turn submission.")
      .state;
  }

  state = recordTurnIdentities(state, turn);
  state = removeQueueMatch(state, turn.turnId);
  if (phase === "running") {
    state = clearUncertainNoticeForTurn(state, turn.turnId);
  }
  if (existing) {
    state = { ...state, turns: replaceTurn(state.turns, updateTurnForSnapshot(existing, phase)) };
  }
  return {
    ...state,
    activeTurn: turn,
    activeTurnSteerable: phase === "running",
    stopPending: phase === "cancelling",
  };
}
