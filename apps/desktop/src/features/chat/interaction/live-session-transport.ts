import type { ModelSelection, SessionScope } from "../../../bindings/bindings";
import { decodeSessionScope } from "../session-codec";
import { type AgentHostClient, matchesPendingReply } from "../session-contract";
import { isSameSession, toConversationKey, toSessionKey } from "../session-identity";
import { createDraftSaver } from "./live-draft-saver";
import {
  collectUsedTurnIdentities,
  createRestartSafeIdentityAllocator,
  type TurnIdentityAllocator,
} from "./live-id-allocator";
import type { LiveChatAction } from "./live-session-actions";
import {
  canMutateLiveSession,
  createLiveChatStore,
  isSupersededScope,
  projectChatView,
  reduceLiveChatStore,
  selectConversationDraft,
  selectLiveSessionState,
  validateLiveModelChange,
  validateLiveSubmit,
} from "./live-session-reducer";
import type {
  ConnectSessionOptions,
  LiveChatController,
  LiveChatStoreState,
  SessionSnapshotSource,
} from "./live-session-types";
import {
  buildConnectCommand,
  dispatchNextQueuedItem,
  loadValidatedSnapshot,
  runSessionEventLoop,
  sendValidatedCommand,
  submitValidatedTurn,
  type TransportLoopContext,
} from "./live-transport-loop";

export type CreateLiveSessionControllerOptions = {
  readonly hostClient: AgentHostClient;
  readonly snapshotSource?: SessionSnapshotSource | undefined;
  readonly idAllocator?: TurnIdentityAllocator | undefined;
  readonly draftSaveDebounceMs?: number | undefined;
  readonly onStateChange?: ((store: LiveChatStoreState) => void) | undefined;
};

function noopReply(): void {}

/** Coordinates host client calls, snapshots, restart-safe IDs, draft saves, and event loops. */
export function createLiveSessionController(
  options: CreateLiveSessionControllerOptions,
): LiveChatController {
  const { hostClient, snapshotSource, onStateChange } = options;
  const idAllocator = options.idAllocator ?? createRestartSafeIdentityAllocator();
  let store = createLiveChatStore();
  let disposed = false;
  const loops = new Map<string, AbortController>();
  const loopRunning = new Set<string>();

  const dispatch = (action: LiveChatAction) => {
    const next = reduceLiveChatStore(store, action);
    if (next === store) return;
    store = next;
    onStateChange?.(store);
  };
  const draftSaver = createDraftSaver({
    hostClient,
    getStore: () => store,
    isDisposed: () => disposed,
    dispatch,
    draftSaveDebounceMs: options.draftSaveDebounceMs ?? 250,
  });
  const loopCtx: TransportLoopContext = {
    hostClient,
    snapshotSource,
    idAllocator,
    getStore: () => store,
    isDisposed: () => disposed,
    dispatch,
    loopRunning,
  };
  const abortLoop = (scope: SessionScope) => {
    const key = toSessionKey(scope);
    const existing = loops.get(key);
    if (!existing) return;
    loops.delete(key);
    loopRunning.delete(key);
    existing.abort();
  };
  const startLoop = (scope: SessionScope) => {
    abortLoop(scope);
    const ctrl = new AbortController();
    loops.set(toSessionKey(scope), ctrl);
    return ctrl;
  };
  const syncAfterSubmit = (scope: SessionScope) => {
    void draftSaver.syncAfterSubmit(scope);
  };
  const connectSession = async (rawScope: SessionScope, opts?: ConnectSessionOptions) => {
    if (disposed) return;
    const scope = decodeSessionScope(rawScope);
    const prev = store.activeScopesByConversation[toConversationKey(scope)];
    if (prev && !isSameSession(prev, scope)) {
      draftSaver.cancel(prev);
      abortLoop(prev);
      dispatch({
        type: "disconnect_session",
        scope: prev,
        reason: "Reconnected on a new attempt.",
      });
    }
    const ctrl = startLoop(scope);
    dispatch({
      type: "ensure_session",
      scope,
      connectionStatus: prev ? "reconnecting" : "connecting",
      capabilities: opts?.capabilities,
      model: opts?.model,
      modelOptions: opts?.modelOptions,
    });
    const loaded = await loadValidatedSnapshot(loopCtx, scope, ctrl.signal, "connect", opts);
    if (!loaded) return;
    if (ctrl.signal.aborted || disposed || isSupersededScope(store, scope)) return;
    const state = selectLiveSessionState(store, scope);
    const after = Math.max(opts?.resumeAfter ?? 0, state.lastEventSequence, state.resumeCursor);
    const cmd = buildConnectCommand(
      after,
      state.capabilities.resume,
      state.model,
      opts?.mcpServers,
    );
    const res = await sendValidatedCommand(hostClient, scope, cmd);
    if (ctrl.signal.aborted || disposed || isSupersededScope(store, scope)) return;
    if (!res.ok) {
      dispatch({ type: "set_connection_status", scope, status: "disconnected", error: res.error });
      return;
    }
    if (cmd.kind === "resume") {
      dispatch({ type: "set_connection_status", scope, status: "ready", error: null });
    }
    void runSessionEventLoop(loopCtx, scope, ctrl.signal);
  };
  const isMutable = (scope: SessionScope) => !disposed && canMutateLiveSession(store, scope).ok;
  const replyToPending: LiveChatController["replyToPending"] = async (scope, reply) => {
    if (!isMutable(scope)) return false;
    if (!matchesPendingReply(projectChatView(store, scope, noopReply), reply)) return false;
    const before = selectLiveSessionState(store, scope);
    if (!before.pending || before.pending.submitting) return false;
    dispatch({ type: "mark_reply_submitting", scope, reply });
    const res = await sendValidatedCommand(hostClient, scope, reply.command);
    if (disposed || isSupersededScope(store, scope)) return false;
    if (!res.ok) {
      dispatch({ type: "reply_submit_failed", scope, reply, error: res.error });
      return false;
    }
    return true;
  };

  return {
    getStore: () => store,
    getSessionState: (scope) => selectLiveSessionState(store, scope),
    getDraftState: (scope) => selectConversationDraft(store, scope),
    getChatView: (scope) =>
      projectChatView(store, scope, (reply) => void replyToPending(scope, reply)),
    connectSession,
    async resyncSession(scope) {
      if (disposed || !snapshotSource || isSupersededScope(store, scope)) return;
      const ctrl = startLoop(scope);
      const ok = await loadValidatedSnapshot(loopCtx, scope, ctrl.signal, "resync");
      if (ok && !ctrl.signal.aborted && !disposed && !isSupersededScope(store, scope)) {
        dispatch({ type: "set_connection_status", scope, status: "ready", error: null });
        void runSessionEventLoop(loopCtx, scope, ctrl.signal);
      }
    },
    disconnectSession(scope, reason) {
      if (isSupersededScope(store, scope)) return;
      draftSaver.cancel(scope);
      abortLoop(scope);
      dispatch({ type: "disconnect_session", scope, reason });
    },
    setDraft(scope, draft) {
      if (isSupersededScope(store, scope)) return;
      dispatch({ type: "set_draft", scope, draft });
      draftSaver.schedule(scope);
    },
    setDraftSelection(scope, selection) {
      if (isSupersededScope(store, scope)) return;
      dispatch({ type: "set_draft_selection", scope, selection });
    },
    flushDraft: draftSaver.flush,
    submitDraft: (scope, attachments = []) =>
      submitValidatedTurn(
        loopCtx,
        scope,
        "send",
        selectConversationDraft(store, scope).draft,
        attachments,
        true,
        syncAfterSubmit,
      ),
    async queueFollowUp(scope, attachments = []) {
      if (!isMutable(scope)) return false;
      const state = selectLiveSessionState(store, scope);
      const text = selectConversationDraft(store, scope).draft;
      const check = validateLiveSubmit(state, "queue", text, attachments);
      if (!check.ok) {
        dispatch({ type: "record_unsupported", scope, action: "queue", reason: check.reason });
        return false;
      }
      draftSaver.cancel(scope);
      const id = idAllocator.nextQueueId(collectUsedTurnIdentities(state).usedQueueIds);
      dispatch({ type: "enqueue_follow_up", scope, id, text, attachments, clearDraft: true });
      syncAfterSubmit(scope);
      await dispatchNextQueuedItem(loopCtx, scope);
      return true;
    },
    steerTurn: (scope, attachments = []) =>
      submitValidatedTurn(
        loopCtx,
        scope,
        "steer",
        selectConversationDraft(store, scope).draft,
        attachments,
        true,
        syncAfterSubmit,
      ),
    async stopTurn(scope) {
      if (!isMutable(scope)) return false;
      const state = selectLiveSessionState(store, scope);
      if (!state.activeTurn || state.stopPending) return false;
      dispatch({ type: "set_stop_pending", scope, pending: true });
      const res = await sendValidatedCommand(hostClient, scope, {
        kind: "stop",
        turn: state.activeTurn,
      });
      if (disposed || isSupersededScope(store, scope)) return false;
      if (!res.ok) dispatch({ type: "set_stop_pending", scope, pending: false });
      return res.ok;
    },
    async selectModel(scope, model: ModelSelection) {
      if (!isMutable(scope)) return false;
      const check = validateLiveModelChange(selectLiveSessionState(store, scope), model);
      if (!check.ok) {
        dispatch({
          type: "record_unsupported",
          scope,
          action: "selectModel",
          reason: check.reason,
        });
        return false;
      }
      const res = await sendValidatedCommand(hostClient, scope, { kind: "selectModel", model });
      if (disposed || isSupersededScope(store, scope)) return false;
      if (res.ok) dispatch({ type: "model_selected", scope, model });
      return res.ok;
    },
    replyToPending,
    retryKnownFailure(scope, source = "current_draft") {
      if (!isMutable(scope)) return Promise.resolve(false);
      const state = selectLiveSessionState(store, scope);
      if (state.notice.kind !== "known_failure") return Promise.resolve(false);
      const draft = selectConversationDraft(store, scope).draft;
      return submitValidatedTurn(
        loopCtx,
        scope,
        "send",
        source === "original" ? state.notice.messageText : draft,
        source === "original" ? state.notice.attachments : [],
        source !== "original" || draft === state.notice.messageText,
        syncAfterSubmit,
      );
    },
    restoreUncertainDraft(scope) {
      if (!isSupersededScope(store, scope)) dispatch({ type: "restore_uncertain_draft", scope });
    },
    dismissNotice(scope) {
      if (!isSupersededScope(store, scope)) dispatch({ type: "dismiss_notice", scope });
    },
    async resumeQueue(scope) {
      if (!isMutable(scope)) return;
      dispatch({ type: "resume_queue", scope });
      await dispatchNextQueuedItem(loopCtx, scope);
    },
    removeQueuedFollowUp(scope, id) {
      if (isMutable(scope)) dispatch({ type: "remove_queued_follow_up", scope, id });
    },
    restoreQueuedFollowUp(scope, id) {
      if (isMutable(scope)) dispatch({ type: "restore_queued_follow_up", scope, id });
    },
    dispose() {
      disposed = true;
      draftSaver.dispose();
      for (const ctrl of loops.values()) ctrl.abort();
      loops.clear();
      loopRunning.clear();
    },
  };
}
