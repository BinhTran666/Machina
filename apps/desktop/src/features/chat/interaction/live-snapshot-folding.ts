import type { EventFrame, ModelOption, SessionScope } from "../../../bindings/bindings";
import { decodeSessionScope } from "../session-codec";
import { decodeCommandFrame, decodeEventFrame } from "../session-frames";
import { isSameSession, toConversationKey, toSessionKey } from "../session-identity";
import { formatSessionError } from "./live-session-errors";
import type {
  LiveSessionState,
  LiveTurnState,
  SessionSnapshot,
  SessionSnapshotRecord,
} from "./live-session-types";
import { applyTurnUpdate } from "./live-turn-folding";
import {
  appendReceipt,
  carryOverUnsentFollowUps,
  closePendingAsReceipt,
  createEmptyLiveSession,
  type FoldOutcome,
  type HistoricalRequest,
  pauseQueuedItems,
  receiptFromRequest,
  recordSnapshotSubmit,
  recordTurnIdentities,
  rejectLiveEvent,
  replaceTurn,
  UNCONFIRMED_REASON,
} from "./live-turn-state";

export function validateSessionSnapshot(
  raw: SessionSnapshot,
  expectedScope?: SessionScope,
): {
  readonly snapshot: SessionSnapshot;
  readonly rejectedCount: number;
} {
  const scope = decodeSessionScope(raw.scope);
  const expectedKey = toConversationKey(expectedScope ?? scope);
  if (toConversationKey(scope) !== expectedKey) {
    throw new Error("Snapshot scope does not match requested conversation.");
  }
  const records: SessionSnapshotRecord[] = [];
  let rejectedCount = 0;
  for (const record of raw.records) {
    try {
      const decoded: SessionSnapshotRecord =
        record.kind === "intent"
          ? { kind: "intent", frame: decodeCommandFrame(record.frame) }
          : { kind: "event", frame: decodeEventFrame(record.frame) };
      if (toConversationKey(decoded.frame.scope) !== expectedKey) {
        rejectedCount += 1;
        continue;
      }
      records.push(decoded);
    } catch {
      rejectedCount += 1;
    }
  }
  return { snapshot: { ...raw, scope, records }, rejectedCount };
}

export function applyDisconnectSession(state: LiveSessionState, reason: string): LiveSessionState {
  let notice = state.notice;
  const turns = state.turns.map((turn) => {
    if (turn.status !== "submitting") return turn;
    notice = {
      kind: "uncertain_delivery",
      uncertainTurnId: turn.turn.turnId,
      messageText: turn.prompt,
      reason,
    };
    return {
      ...turn,
      delivery: "unconfirmed" as const,
      status: "uncertain_delivery" as const,
      sealed: true,
    };
  });
  const closed = closePendingAsReceipt(
    {
      ...state,
      turns,
      activeTurn: null,
      activeTurnSteerable: false,
      stopPending: false,
      connectionStatus: "disconnected",
      notice,
    },
    "interrupted",
  );
  return pauseQueuedItems(closed, reason);
}

export function applyLiveEventFrame(state: LiveSessionState, frame: EventFrame): FoldOutcome {
  if (!isSameSession(frame.scope, state.scope)) {
    return rejectLiveEvent(state, "Event rejected for mismatched session scope.");
  }
  if (frame.sequence <= state.lastEventSequence) {
    return rejectLiveEvent(state, "Duplicate event sequence ignored.");
  }
  if (frame.sequence > state.lastEventSequence + 1) {
    const stale = closePendingAsReceipt(state, "expired");
    return {
      state: {
        ...stale,
        connectionStatus: "stale",
        resyncRequired: true,
        canResync: true,
        sessionError: "stale",
        notice: { kind: "stale", reason: formatSessionError("stale"), canResync: true },
        rejectedEventCount: stale.rejectedEventCount + 1,
        lastRejectedReason: "Event sequence gap detected; resynchronization required.",
      },
    };
  }
  const advanced: LiveSessionState = {
    ...state,
    lastEventSequence: frame.sequence,
    resumeCursor: Math.max(state.resumeCursor, frame.sequence),
  };
  switch (frame.event.kind) {
    case "ready":
      return {
        state: {
          ...advanced,
          connectionStatus: "ready",
          sessionEstablished: true,
          resyncRequired: false,
          canResync: false,
          sessionError: null,
          capabilities: frame.event.capabilities,
          model: frame.event.model,
        },
      };
    case "turn":
      return applyTurnUpdate(advanced, frame.event.turn, frame.event.update, {
        isHistorical: false,
      });
    case "error": {
      const closed = closePendingAsReceipt(
        advanced,
        frame.event.error === "stale" || frame.event.error === "timeout"
          ? "expired"
          : "interrupted",
      );
      const reason = formatSessionError(frame.event.error);
      const isStale = frame.event.error === "stale";
      return {
        state: pauseQueuedItems(
          {
            ...closed,
            sessionError: frame.event.error,
            connectionStatus: isStale ? "stale" : closed.connectionStatus,
            resyncRequired: isStale ? true : closed.resyncRequired,
            canResync: isStale ? true : closed.canResync,
            notice: isStale
              ? { kind: "stale", reason, canResync: true }
              : { kind: "session_failed", error: frame.event.error, reason },
          },
          reason,
        ),
      };
    }
  }
}

export function foldSessionSnapshot(
  scope: SessionScope,
  snapshot: SessionSnapshot,
  modelOptions: readonly ModelOption[] = [],
  existingState?: LiveSessionState,
): {
  readonly state: LiveSessionState;
  readonly snapshotDraft: string | null;
  readonly rejected: boolean;
} {
  const conversationKey = toConversationKey(scope);
  if (toConversationKey(snapshot.scope) !== conversationKey) {
    return {
      state: rejectLiveEvent(
        existingState ?? createEmptyLiveSession(scope, modelOptions),
        "Snapshot scope does not match requested conversation.",
      ).state,
      snapshotDraft: null,
      rejected: true,
    };
  }
  const sameAttempt = isSameSession(snapshot.scope, scope);
  let state = createEmptyLiveSession(scope, modelOptions);
  const initialCaps = snapshot.capabilities ?? existingState?.capabilities;
  if (initialCaps) state = { ...state, capabilities: initialCaps };
  if (snapshot.model !== undefined) state = { ...state, model: snapshot.model };
  const seenEvents = new Set<string>();
  const openRequests = new Map<string, HistoricalRequest>();
  const inputAnswers = new Map<string, string>();
  const consumedDraftBySubmission = new Map<string, string>();
  let snapshotDraft: string | null = snapshot.draft ?? null;
  let established = snapshot.resumeAfter > 0 || (existingState?.sessionEstablished ?? false);

  for (const record of snapshot.records) {
    if (toConversationKey(record.frame.scope) !== conversationKey) continue;
    if (record.kind === "intent") {
      const cmd = record.frame.command;
      if (cmd.kind === "start" || cmd.kind === "resume") {
        established = true;
      } else if (cmd.kind === "saveDraft") {
        snapshotDraft = cmd.text;
      } else if (cmd.kind === "input") {
        state = recordTurnIdentities(state, cmd.turn);
        inputAnswers.set(`${cmd.turn.turnId}\0${cmd.requestId}`, cmd.answer);
      } else if (cmd.kind === "stop" || cmd.kind === "permission") {
        state = recordTurnIdentities(state, cmd.turn);
      } else if (cmd.kind === "submit") {
        state = recordTurnIdentities(state, cmd.turn);
        if (snapshotDraft !== null && snapshotDraft === cmd.text) {
          consumedDraftBySubmission.set(cmd.turn.submissionId, cmd.text);
          snapshotDraft = "";
        }
        state = recordSnapshotSubmit(state, cmd);
      }
      continue;
    }
    const eventKey = `${toSessionKey(record.frame.scope)}#${record.frame.sequence}`;
    if (seenEvents.has(eventKey)) continue;
    seenEvents.add(eventKey);
    established = true;
    const ev = record.frame.event;
    if (ev.kind === "ready") {
      state = { ...state, capabilities: ev.capabilities, model: ev.model };
    } else if (ev.kind === "turn") {
      if (ev.update.kind === "permissionRequested" || ev.update.kind === "inputRequested") {
        openRequests.set(`${ev.turn.turnId}\0${ev.update.requestId}`, {
          turn: ev.turn,
          request: ev.update,
        });
      } else if (ev.update.kind === "permissionResolved" || ev.update.kind === "inputResolved") {
        openRequests.delete(`${ev.turn.turnId}\0${ev.update.requestId}`);
      } else if (ev.update.kind === "delivery" && ev.update.state === "notSent") {
        const consumed = consumedDraftBySubmission.get(ev.turn.submissionId);
        if (snapshotDraft === "" && consumed !== undefined) {
          snapshotDraft = consumed;
        }
      }
      const answer =
        ev.update.kind === "inputResolved"
          ? inputAnswers.get(`${ev.turn.turnId}\0${ev.update.requestId}`)
          : undefined;
      state = applyTurnUpdate(state, ev.turn, ev.update, {
        isHistorical: true,
        inputAnswer: answer,
      }).state;
    }
  }

  for (const open of openRequests.values()) {
    state = appendReceipt(state, receiptFromRequest(open.turn, open.request, "expired"));
  }
  for (const turn of state.turns) {
    if (!turn.sealed && turn.delivery === "pending") {
      const updated: LiveTurnState = {
        ...turn,
        delivery: "unconfirmed",
        status: "uncertain_delivery",
        sealed: !sameAttempt,
      };
      state = {
        ...state,
        turns: replaceTurn(state.turns, updated),
        notice: {
          kind: "uncertain_delivery",
          uncertainTurnId: turn.turn.turnId,
          messageText: turn.prompt,
          reason: UNCONFIRMED_REASON,
        },
      };
    }
  }
  const finalState: LiveSessionState = {
    ...state,
    connectionStatus: sameAttempt ? "ready" : "connecting",
    lastEventSequence: sameAttempt ? snapshot.resumeAfter : 0,
    lastHostSnapshotSequence: 0,
    resumeCursor: Math.max(snapshot.resumeAfter, existingState?.resumeCursor ?? 0),
    sessionEstablished: established,
    journalOffset: snapshot.journalOffset ?? snapshot.records.length,
    resyncRequired: false,
    canResync: false,
    pending: null,
    activeTurn: null,
    activeTurnSteerable: false,
    stopPending: false,
  };
  return {
    state: carryOverUnsentFollowUps(existingState, finalState),
    snapshotDraft,
    rejected: false,
  };
}
