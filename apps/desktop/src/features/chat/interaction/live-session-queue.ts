import type {
  AttachmentId,
  ModelOption,
  ModelSelection,
  SendMode,
  SessionScope,
} from "../../../bindings/bindings";
import { isBlankMessage } from "../keyboard-submission";
import type { ChatReply, ChatView } from "../session-contract";
import { isSameSession, toConversationKey, toSessionKey } from "../session-identity";
import type { LiveChatAction } from "./live-session-actions";
import { formatSessionError, isUncertainDeliveryError } from "./live-session-errors";
import type {
  ConversationDraftState,
  LiveChatStoreState,
  LiveSessionState,
} from "./live-session-types";
import { createEmptyLiveSession, pauseQueuedItems, recordTurnIdentities } from "./live-turn-state";

export const EMPTY_DRAFT: ConversationDraftState = {
  draft: "",
  selection: null,
  lastSavedDraft: null,
};

export type ValidationResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

export function selectLiveSessionState(
  store: LiveChatStoreState,
  scope: SessionScope,
  modelOptions: readonly ModelOption[] = [],
): LiveSessionState {
  return store.sessions[toSessionKey(scope)] ?? createEmptyLiveSession(scope, modelOptions);
}

export function selectConversationDraft(
  store: LiveChatStoreState,
  scope: SessionScope,
): ConversationDraftState {
  return store.draftsByConversation[toConversationKey(scope)] ?? EMPTY_DRAFT;
}

export function isSupersededScope(store: LiveChatStoreState, scope: SessionScope): boolean {
  const active = store.activeScopesByConversation[toConversationKey(scope)];
  return active !== undefined && !isSameSession(active, scope);
}

export function validateLiveSessionMutable(state: LiveSessionState): ValidationResult {
  if (state.resyncRequired || state.connectionStatus === "stale") {
    return { ok: false, reason: "Session is out of date. Resynchronize before continuing." };
  }
  if (state.connectionStatus === "disconnected") {
    return { ok: false, reason: "Session is disconnected. Reconnect before continuing." };
  }
  if (state.connectionStatus !== "ready") {
    return { ok: false, reason: "Session is not ready yet." };
  }
  return { ok: true };
}

export function canMutateLiveSession(
  store: LiveChatStoreState,
  scope: SessionScope,
): ValidationResult {
  if (isSupersededScope(store, scope)) {
    return { ok: false, reason: "Session attempt has been superseded." };
  }
  return validateLiveSessionMutable(selectLiveSessionState(store, scope));
}

export function withSession(
  store: LiveChatStoreState,
  scope: SessionScope,
  next: LiveSessionState,
  options?: { readonly activate?: boolean | undefined },
): LiveChatStoreState {
  const key = toSessionKey(scope);
  const convKey = toConversationKey(scope);
  const currentActive = store.activeScopesByConversation[convKey];
  const shouldActivate = options?.activate === true || currentActive === undefined;
  const nextActive = shouldActivate ? scope : currentActive;
  if (store.sessions[key] === next && currentActive === nextActive) {
    return store;
  }
  return {
    ...store,
    sessions: { ...store.sessions, [key]: next },
    activeScopesByConversation: shouldActivate
      ? { ...store.activeScopesByConversation, [convKey]: scope }
      : store.activeScopesByConversation,
  };
}

export function withDraft(
  store: LiveChatStoreState,
  scope: SessionScope,
  updater: (current: ConversationDraftState) => ConversationDraftState,
): LiveChatStoreState {
  const convKey = toConversationKey(scope);
  const current = store.draftsByConversation[convKey] ?? EMPTY_DRAFT;
  const next = updater(current);
  if (next === current) return store;
  return { ...store, draftsByConversation: { ...store.draftsByConversation, [convKey]: next } };
}

export function restoreIntoDraft(current: string, text: string): string {
  if (isBlankMessage(current)) return text;
  return current.includes(text) ? current : `${current}\n\n${text}`;
}

export function validateLiveSubmit(
  state: LiveSessionState,
  mode: SendMode,
  text: string,
  attachments: readonly AttachmentId[],
): ValidationResult {
  const mutable = validateLiveSessionMutable(state);
  if (!mutable.ok) return mutable;
  if (isBlankMessage(text) && attachments.length === 0) {
    return { ok: false, reason: "Enter a message or attach a file before sending." };
  }
  if (attachments.length > 0 && !state.capabilities.attachments) {
    return { ok: false, reason: "Attachments are not supported by this session." };
  }
  if (mode === "queue" && !state.capabilities.queue) {
    return { ok: false, reason: "Queued follow-ups are not supported by this session." };
  }
  if (mode === "steer") {
    if (!state.capabilities.steer) {
      return { ok: false, reason: "Steering is not supported by this session." };
    }
    if (!state.activeTurn) return { ok: false, reason: "There is no active turn to steer." };
  }
  if (mode === "send" && state.activeTurn) {
    return { ok: false, reason: "A turn is already active. Wait, stop, queue, or steer instead." };
  }
  return { ok: true };
}

export function validateLiveModelChange(
  state: LiveSessionState,
  model: ModelSelection,
): ValidationResult {
  const mutable = validateLiveSessionMutable(state);
  if (!mutable.ok) return mutable;
  if (!state.capabilities.modelSelection) {
    return { ok: false, reason: "Model selection is not supported by this session." };
  }
  if (model.effort !== null && !state.capabilities.effort) {
    return { ok: false, reason: "Effort selection is not supported by this session." };
  }
  return { ok: true };
}

export function projectChatView(
  store: LiveChatStoreState,
  scope: SessionScope,
  onReply: (reply: ChatReply) => void,
): ChatView {
  const state = selectLiveSessionState(store, scope);
  const draftState = selectConversationDraft(store, scope);
  const pending = state.pending;
  const canExposePending =
    pending !== null &&
    state.sessionError === null &&
    !pending.submitting &&
    (pending.request.kind === "inputRequested"
      ? state.capabilities.input
      : state.capabilities.permissions);
  return {
    scope: state.scope,
    capabilities: state.capabilities,
    model: state.model,
    turns: state.turns.map((turn) => ({
      turn: turn.turn,
      prompt: turn.prompt,
      updates: turn.updates,
    })),
    draft: draftState.draft,
    pending: canExposePending ? { turn: pending.turn, request: pending.request } : null,
    error: state.sessionError,
    onReply,
  };
}

export function reduceQueueAndDraftAction(
  store: LiveChatStoreState,
  state: LiveSessionState,
  action: LiveChatAction,
): LiveChatStoreState | null {
  switch (action.type) {
    case "set_draft":
      return withDraft(store, action.scope, (cur) =>
        cur.draft === action.draft ? cur : { ...cur, draft: action.draft },
      );
    case "set_draft_selection":
      return withDraft(store, action.scope, (cur) => ({ ...cur, selection: action.selection }));
    case "mark_draft_saved":
      return withDraft(store, action.scope, (cur) => ({ ...cur, lastSavedDraft: action.draft }));
    case "enqueue_follow_up": {
      const item = {
        id: action.id,
        turn: null,
        text: action.text,
        attachments: action.attachments,
        status: state.queuePaused ? ("paused" as const) : ("waiting" as const),
        error: null,
      };
      let nextStore = withSession(store, action.scope, {
        ...state,
        queuedFollowUps: [...state.queuedFollowUps, item],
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
    case "mark_queue_item_submitting": {
      const recorded = recordTurnIdentities(state, action.turn);
      return withSession(store, action.scope, {
        ...recorded,
        queuedFollowUps: recorded.queuedFollowUps.map((item) =>
          item.id === action.id
            ? { ...item, turn: action.turn, status: "submitting", error: null }
            : item,
        ),
      });
    }
    case "queue_item_submit_failed": {
      const reason = formatSessionError(action.error);
      const itemText = state.queuedFollowUps.find((i) => i.id === action.id)?.text ?? "";
      const notice = isUncertainDeliveryError(action.error)
        ? {
            kind: "uncertain_delivery" as const,
            uncertainTurnId: action.id,
            messageText: itemText,
            reason,
          }
        : { kind: "session_failed" as const, error: action.error, reason };
      const next = pauseQueuedItems(
        {
          ...state,
          queuedFollowUps: state.queuedFollowUps.map((item) =>
            item.id === action.id ? { ...item, status: "failed", error: action.error } : item,
          ),
          notice,
        },
        reason,
      );
      return withSession(store, action.scope, next);
    }
    case "pause_queue":
      return withSession(store, action.scope, pauseQueuedItems(state, action.reason));
    case "resume_queue":
      return withSession(store, action.scope, {
        ...state,
        queuePaused: false,
        queuePauseReason: null,
        queuedFollowUps: state.queuedFollowUps.map((item) =>
          item.turn === null && (item.status === "paused" || item.status === "failed")
            ? { ...item, status: "waiting", error: null }
            : item,
        ),
      });
    case "remove_queued_follow_up":
      return withSession(store, action.scope, {
        ...state,
        queuedFollowUps: state.queuedFollowUps.filter((item) => item.id !== action.id),
      });
    case "restore_queued_follow_up": {
      const item = state.queuedFollowUps.find((q) => q.id === action.id);
      if (!item) return store;
      const nextStore = withSession(store, action.scope, {
        ...state,
        queuedFollowUps: state.queuedFollowUps.filter((q) => q.id !== action.id),
      });
      return withDraft(nextStore, action.scope, (cur) => ({
        ...cur,
        draft: restoreIntoDraft(cur.draft, item.text),
      }));
    }
    default:
      return null;
  }
}
