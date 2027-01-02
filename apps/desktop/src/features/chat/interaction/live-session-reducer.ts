import { isBlankMessage } from "../keyboard-submission";
import { isSameSession, toConversationKey, toSessionKey } from "../session-identity";
import { applyHostSnapshot } from "./live-host-snapshot";
import type { LiveChatAction } from "./live-session-actions";
import { formatSessionError } from "./live-session-errors";
import {
  canMutateLiveSession,
  isSupersededScope,
  projectChatView,
  reduceQueueAndDraftAction,
  restoreIntoDraft,
  selectConversationDraft,
  selectLiveSessionState,
  validateLiveModelChange,
  validateLiveSessionMutable,
  validateLiveSubmit,
  withDraft,
  withSession,
} from "./live-session-queue";
import type { LiveChatStoreState, LiveSessionState } from "./live-session-types";
import {
  applyDisconnectSession,
  applyLiveEventFrame,
  foldSessionSnapshot,
} from "./live-snapshot-folding";
import { applySubmitFailure } from "./live-turn-delivery";
import {
  closePendingAsReceipt,
  createEmptyTurn,
  matchesPending,
  recordTurnIdentities,
  transferUnsentFollowUps,
} from "./live-turn-state";

export {
  canMutateLiveSession,
  isSupersededScope,
  projectChatView,
  selectConversationDraft,
  selectLiveSessionState,
  validateLiveModelChange,
  validateLiveSessionMutable,
  validateLiveSubmit,
};

export function createLiveChatStore(): LiveChatStoreState {
  return { sessions: {}, activeScopesByConversation: {}, draftsByConversation: {} };
}

export function reduceLiveChatStore(
  store: LiveChatStoreState,
  action: LiveChatAction,
): LiveChatStoreState {
  if (action.type !== "ensure_session" && isSupersededScope(store, action.scope)) {
    return store;
  }
  const state = selectLiveSessionState(store, action.scope);
  const handled = reduceQueueAndDraftAction(store, state, action);
  if (handled !== null) return handled;

  switch (action.type) {
    case "ensure_session": {
      const baseNext: LiveSessionState = {
        ...state,
        scope: action.scope,
        ...(action.connectionStatus !== undefined
          ? { connectionStatus: action.connectionStatus }
          : {}),
        ...(action.capabilities !== undefined ? { capabilities: action.capabilities } : {}),
        ...(action.model !== undefined ? { model: action.model } : {}),
        ...(action.modelOptions !== undefined ? { modelOptions: action.modelOptions } : {}),
      };
      const prevActive = store.activeScopesByConversation[toConversationKey(action.scope)];
      if (prevActive && !isSameSession(prevActive, action.scope)) {
        const prevKey = toSessionKey(prevActive);
        const prevState = store.sessions[prevKey];
        const carriedResumeCursor = Math.max(
          baseNext.resumeCursor,
          prevState?.lastEventSequence ?? 0,
          prevState?.resumeCursor ?? 0,
        );
        const withCursor: LiveSessionState = {
          ...baseNext,
          resumeCursor: carriedResumeCursor,
          sessionEstablished:
            baseNext.sessionEstablished || (prevState?.sessionEstablished ?? false),
        };
        const { prev, next } = transferUnsentFollowUps(prevState, withCursor);
        const nextStore =
          prev && prev !== prevState
            ? { ...store, sessions: { ...store.sessions, [prevKey]: prev } }
            : store;
        return withSession(nextStore, action.scope, next, { activate: true });
      }
      return withSession(store, action.scope, baseNext, { activate: true });
    }
    case "set_connection_status":
      return withSession(store, action.scope, {
        ...state,
        connectionStatus: action.status,
        ...(action.status === "ready"
          ? { resyncRequired: false, canResync: false, sessionEstablished: true }
          : {}),
        ...(action.established ? { sessionEstablished: true } : {}),
        ...(action.error !== undefined ? { sessionError: action.error } : {}),
      });
    case "apply_snapshot": {
      const opts = action.modelOptions ?? state.modelOptions;
      const {
        state: folded,
        snapshotDraft,
        rejected,
      } = foldSessionSnapshot(action.scope, action.snapshot, opts, state);
      const nextStore = withSession(store, action.scope, folded);
      if (rejected) return nextStore;
      return withDraft(nextStore, action.scope, (cur) => {
        if (snapshotDraft === null) return { ...cur, lastSavedDraft: cur.lastSavedDraft ?? "" };
        const blank = isBlankMessage(cur.draft);
        return {
          draft: blank ? snapshotDraft : cur.draft,
          selection: blank ? null : cur.selection,
          lastSavedDraft: snapshotDraft,
        };
      });
    }
    case "apply_event_frame": {
      const outcome = applyLiveEventFrame(state, action.frame);
      let nextStore = withSession(store, action.scope, outcome.state);
      if (outcome.restoredDraft !== undefined) {
        const text = outcome.restoredDraft;
        nextStore = withDraft(nextStore, action.scope, (cur) =>
          isBlankMessage(cur.draft) ? { ...cur, draft: text, selection: null } : cur,
        );
      }
      return nextStore;
    }
    case "apply_host_snapshot":
      return withSession(store, action.scope, applyHostSnapshot(state, action.snapshot));
    case "record_rejected_event":
      return withSession(store, action.scope, {
        ...state,
        rejectedEventCount: state.rejectedEventCount + 1,
        lastRejectedReason: action.reason,
      });
    case "mark_stale":
      return withSession(store, action.scope, {
        ...closePendingAsReceipt(state, "expired"),
        connectionStatus: "stale",
        resyncRequired: true,
        canResync: action.canResync,
        sessionError: "stale",
        notice: { kind: "stale", reason: action.reason, canResync: action.canResync },
      });
    case "begin_submit": {
      const idx = state.turns.findIndex((t) => t.turn.turnId === action.turn.turnId);
      if (action.mode !== "steer" && (idx >= 0 || state.seenTurnIds.includes(action.turn.turnId))) {
        return withSession(store, action.scope, {
          ...state,
          rejectedEventCount: state.rejectedEventCount + 1,
          lastRejectedReason: "Rejected duplicate turn ID on non-steer submit.",
        });
      }
      if (state.seenSubmissionIds.includes(action.turn.submissionId)) {
        return withSession(store, action.scope, {
          ...state,
          rejectedEventCount: state.rejectedEventCount + 1,
          lastRejectedReason: "Rejected reused submission ID.",
        });
      }
      const turns =
        idx < 0
          ? [
              ...state.turns,
              createEmptyTurn(
                action.turn,
                action.mode,
                action.text,
                action.attachments,
                "submitting",
              ),
            ]
          : state.turns.map((t, i) =>
              i === idx
                ? {
                    ...t,
                    latestSubmissionId: action.turn.submissionId,
                    submissions: t.submissions.some(
                      (s) => s.submissionId === action.turn.submissionId,
                    )
                      ? t.submissions
                      : [
                          ...t.submissions,
                          {
                            submissionId: action.turn.submissionId,
                            mode: action.mode,
                            text: action.text,
                            attachments: action.attachments,
                          },
                        ],
                  }
                : t,
            );
      const clearNotice =
        state.notice.kind === "known_failure" || state.notice.kind === "unsupported";
      const recorded = recordTurnIdentities(state, action.turn);
      let nextStore = withSession(store, action.scope, {
        ...recorded,
        turns,
        activeTurn: action.turn,
        activeTurnSteerable: true,
        notice: clearNotice ? { kind: "none" } : recorded.notice,
      });
      if (action.clearDraft) {
        nextStore = withDraft(nextStore, action.scope, (cur) => ({
          ...cur,
          draft: "",
          selection: null,
        }));
      }
      return nextStore;
    }
    case "submit_failed": {
      const outcome = applySubmitFailure(state, action);
      if (!outcome) return store;
      let nextStore = withSession(store, action.scope, outcome.state);
      if (outcome.restoredDraft !== undefined) {
        const text = outcome.restoredDraft;
        nextStore = withDraft(nextStore, action.scope, (cur) =>
          isBlankMessage(cur.draft) ? { ...cur, draft: text, selection: null } : cur,
        );
      }
      return nextStore;
    }
    case "set_stop_pending":
      return withSession(store, action.scope, { ...state, stopPending: action.pending });
    case "mark_reply_submitting":
      if (!state.pending || state.pending.submitting || !matchesPending(state, action.reply)) {
        return store;
      }
      return withSession(store, action.scope, {
        ...state,
        pending: { ...state.pending, submitting: true },
      });
    case "reply_submit_failed": {
      if (!matchesPending(state, action.reply)) return store;
      const expired = action.error === "stale" || action.error === "timeout";
      return withSession(store, action.scope, {
        ...closePendingAsReceipt(state, expired ? "expired" : "interrupted"),
        notice: {
          kind: "session_failed",
          error: action.error,
          reason: formatSessionError(action.error),
        },
      });
    }
    case "expire_pending": {
      const closed = closePendingAsReceipt(state, "expired");
      return withSession(
        store,
        action.scope,
        action.reason
          ? {
              ...closed,
              notice: { kind: "session_failed", error: "timeout", reason: action.reason },
            }
          : closed,
      );
    }
    case "model_selected":
      return withSession(store, action.scope, { ...state, model: action.model });
    case "record_unsupported":
      return withSession(store, action.scope, {
        ...state,
        notice: { kind: "unsupported", action: action.action, reason: action.reason },
      });
    case "restore_uncertain_draft": {
      if (state.notice.kind !== "uncertain_delivery") return store;
      const text = state.notice.messageText;
      const nextStore = withDraft(store, action.scope, (cur) => ({
        ...cur,
        draft: restoreIntoDraft(cur.draft, text),
      }));
      return withSession(nextStore, action.scope, { ...state, notice: { kind: "none" } });
    }
    case "dismiss_notice":
      return state.notice.kind === "none"
        ? store
        : withSession(store, action.scope, { ...state, notice: { kind: "none" } });
    case "disconnect_session":
      return withSession(
        store,
        action.scope,
        applyDisconnectSession(state, action.reason ?? formatSessionError("interrupted")),
      );
    default:
      return store;
  }
}
