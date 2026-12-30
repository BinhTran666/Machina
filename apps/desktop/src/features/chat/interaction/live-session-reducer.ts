import { isBlankMessage } from "../keyboard-submission";
import type { LiveChatAction } from "./live-session-actions";
import { formatSessionError, isUncertainDeliveryError } from "./live-session-errors";
import {
  projectChatView,
  reduceQueueAndDraftAction,
  restoreIntoDraft,
  selectConversationDraft,
  selectLiveSessionState,
  validateLiveModelChange,
  validateLiveSubmit,
  withDraft,
  withSession,
} from "./live-session-queue";
import type { LiveChatStoreState, LiveTurnState } from "./live-session-types";
import { applyLiveEventFrame, foldSessionSnapshot } from "./live-snapshot-folding";
import {
  closePendingAsReceipt,
  createEmptyTurn,
  pauseQueuedItems,
  recordTurnIdentities,
} from "./live-turn-state";

export {
  projectChatView,
  selectConversationDraft,
  selectLiveSessionState,
  validateLiveModelChange,
  validateLiveSubmit,
};

export function createLiveChatStore(): LiveChatStoreState {
  return {
    sessions: {},
    activeScopesByConversation: {},
    draftsByConversation: {},
  };
}

export function reduceLiveChatStore(
  store: LiveChatStoreState,
  action: LiveChatAction,
): LiveChatStoreState {
  const state = selectLiveSessionState(store, action.scope);
  const handled = reduceQueueAndDraftAction(store, state, action);
  if (handled !== null) return handled;

  switch (action.type) {
    case "ensure_session":
      return withSession(store, action.scope, {
        ...state,
        scope: action.scope,
        ...(action.connectionStatus !== undefined
          ? { connectionStatus: action.connectionStatus }
          : {}),
        ...(action.capabilities !== undefined ? { capabilities: action.capabilities } : {}),
        ...(action.model !== undefined ? { model: action.model } : {}),
        ...(action.modelOptions !== undefined ? { modelOptions: action.modelOptions } : {}),
      });
    case "set_connection_status":
      return withSession(store, action.scope, {
        ...state,
        connectionStatus: action.status,
        ...(action.error !== undefined ? { sessionError: action.error } : {}),
      });
    case "apply_snapshot": {
      const { state: folded, snapshotDraft } = foldSessionSnapshot(
        action.scope,
        action.snapshot,
        action.modelOptions ?? state.modelOptions,
      );
      let nextStore = withSession(store, action.scope, folded);
      if (snapshotDraft !== null) {
        nextStore = withDraft(nextStore, action.scope, (cur) => ({
          draft: isBlankMessage(cur.draft) ? snapshotDraft : cur.draft,
          selection: isBlankMessage(cur.draft) ? null : cur.selection,
          lastSavedDraft: snapshotDraft,
        }));
      } else {
        nextStore = withDraft(nextStore, action.scope, (cur) => ({
          ...cur,
          lastSavedDraft: cur.lastSavedDraft ?? "",
        }));
      }
      return nextStore;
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
              i === idx ? { ...t, latestSubmissionId: action.turn.submissionId } : t,
            );
      const clearNotice =
        state.notice.kind === "known_failure" || state.notice.kind === "unsupported";
      const recorded = recordTurnIdentities(state, action.turn);
      let nextStore = withSession(store, action.scope, {
        ...recorded,
        turns,
        activeTurn: action.turn,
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
      const uncertain = isUncertainDeliveryError(action.error);
      const reason = formatSessionError(action.error);
      const turns: readonly LiveTurnState[] = state.turns.map((t) =>
        t.turn.turnId === action.turn.turnId
          ? {
              ...t,
              status: uncertain ? "uncertain_delivery" : "failed",
              delivery: uncertain ? "unconfirmed" : "notSent",
              error: action.error,
              sealed: action.mode !== "steer",
            }
          : t,
      );
      const activeTurn =
        action.mode === "steer" || state.activeTurn?.turnId !== action.turn.turnId
          ? state.activeTurn
          : null;
      const notice = uncertain
        ? {
            kind: "uncertain_delivery" as const,
            uncertainTurnId: action.turn.turnId,
            messageText: action.text,
            reason,
          }
        : {
            kind: "known_failure" as const,
            failedTurnId: action.turn.turnId,
            messageText: action.text,
            attachments: action.attachments,
            reason,
            error: action.error,
            retryCount: 0,
          };
      let nextStore = withSession(
        store,
        action.scope,
        pauseQueuedItems({ ...state, turns, activeTurn, stopPending: false, notice }, reason),
      );
      if (!uncertain && action.mode !== "queue") {
        nextStore = withDraft(nextStore, action.scope, (cur) =>
          isBlankMessage(cur.draft) ? { ...cur, draft: action.text, selection: null } : cur,
        );
      }
      return nextStore;
    }
    case "set_stop_pending":
      return withSession(store, action.scope, { ...state, stopPending: action.pending });
    case "mark_reply_submitting":
      if (
        !state.pending ||
        state.pending.submitting ||
        state.pending.request.requestId !== action.reply.command.requestId
      ) {
        return store;
      }
      return withSession(store, action.scope, {
        ...state,
        pending: { ...state.pending, submitting: true },
      });
    case "reply_submit_failed": {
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
    case "disconnect_session": {
      const reason = action.reason ?? formatSessionError("interrupted");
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
          stopPending: false,
          connectionStatus: "disconnected",
          notice,
        },
        "interrupted",
      );
      return withSession(store, action.scope, pauseQueuedItems(closed, reason));
    }
    default:
      return store;
  }
}
