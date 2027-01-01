import type { SessionPhase, SubmissionNotice } from "../conversation-types";
import type { LiveSessionState } from "./live-session-types";

export function mapLiveComposerPhase(state: LiveSessionState): SessionPhase {
  if (state.activeTurn) {
    const turn = state.turns.find((t) => t.turn.turnId === state.activeTurn?.turnId);
    if (state.pending) {
      return {
        kind: "waiting_for_permission",
        turnId: state.activeTurn.turnId,
        requestId: state.pending.request.requestId,
      };
    }
    if (turn?.status === "submitting") {
      return { kind: "sending", turnId: state.activeTurn.turnId, pendingText: turn.prompt };
    }
    return { kind: "streaming", turnId: state.activeTurn.turnId };
  }
  if (state.notice.kind === "known_failure") {
    return { kind: "failed", turnId: state.notice.failedTurnId, reason: state.notice.reason };
  }
  if (state.notice.kind === "uncertain_delivery") {
    return {
      kind: "uncertain_delivery",
      turnId: state.notice.uncertainTurnId,
      reason: state.notice.reason,
    };
  }
  if (state.notice.kind === "cancelled") {
    return { kind: "cancelled", turnId: state.notice.turnId };
  }
  return { kind: "idle" };
}

export function mapLiveComposerNotice(state: LiveSessionState): SubmissionNotice {
  if (state.notice.kind === "known_failure") {
    return {
      kind: "known_failure",
      failedTurnId: state.notice.failedTurnId,
      messageText: state.notice.messageText,
      reason: state.notice.reason,
      retryCount: state.notice.retryCount,
    };
  }
  if (state.notice.kind === "uncertain_delivery") {
    return {
      kind: "uncertain_delivery",
      uncertainTurnId: state.notice.uncertainTurnId,
      messageText: state.notice.messageText,
      reason: state.notice.reason,
    };
  }
  return { kind: "none" };
}

export function formatQuotedDraft(currentDraft: string, text: string): string {
  const quoted = text
    .trim()
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
  if (quoted.length === 0) return currentDraft;
  return currentDraft.trim().length === 0 ? `${quoted}\n\n` : `${currentDraft}\n\n${quoted}\n\n`;
}
