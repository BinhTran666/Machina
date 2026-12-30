import type { SessionScope } from "../../../bindings/bindings";
import type { AgentHostClient } from "../session-contract";
import { isSameSession, toConversationKey } from "../session-identity";
import type { LiveChatAction } from "./live-session-actions";
import {
  canMutateLiveSession,
  isSupersededScope,
  selectConversationDraft,
} from "./live-session-queue";
import type { LiveChatStoreState } from "./live-session-types";
import { sendValidatedCommand } from "./live-transport-loop";

type DraftEntry = {
  timer: ReturnType<typeof globalThis.setTimeout> | null;
  timerScope: SessionScope | null;
  inFlight: Promise<void> | null;
  inFlightScope: SessionScope | null;
  inFlightText: string | null;
  pendingSyncScope: SessionScope | null;
};

export type DraftSaver = {
  readonly schedule: (scope: SessionScope) => void;
  readonly flush: (scope: SessionScope) => Promise<void>;
  readonly syncAfterSubmit: (scope: SessionScope) => Promise<void>;
  readonly cancel: (scope: SessionScope) => void;
  readonly dispose: () => void;
};

/**
 * Serializes saveDraft commands per conversation so delayed saves never
 * overwrite newer edits or leave consumed drafts persisted after submission.
 */
export function createDraftSaver(options: {
  readonly hostClient: AgentHostClient;
  readonly getStore: () => LiveChatStoreState;
  readonly isDisposed: () => boolean;
  readonly dispatch: (action: LiveChatAction) => void;
  readonly draftSaveDebounceMs: number;
}): DraftSaver {
  const { hostClient, getStore, isDisposed, dispatch, draftSaveDebounceMs } = options;
  const entries = new Map<string, DraftEntry>();

  const getEntry = (scope: SessionScope): DraftEntry => {
    const key = toConversationKey(scope);
    let entry = entries.get(key);
    if (!entry) {
      entry = {
        timer: null,
        timerScope: null,
        inFlight: null,
        inFlightScope: null,
        inFlightText: null,
        pendingSyncScope: null,
      };
      entries.set(key, entry);
    }
    return entry;
  };

  const clearTimer = (entry: DraftEntry) => {
    if (entry.timer !== null) {
      globalThis.clearTimeout(entry.timer);
      entry.timer = null;
    }
    entry.timerScope = null;
  };

  const flush = (scope: SessionScope): Promise<void> => {
    if (isDisposed()) return Promise.resolve();
    const store = getStore();
    if (!canMutateLiveSession(store, scope).ok) return Promise.resolve();

    const entry = getEntry(scope);
    clearTimer(entry);

    const draft = selectConversationDraft(store, scope).draft;
    if (entry.inFlight !== null) {
      if (
        entry.inFlightScope !== null &&
        isSameSession(entry.inFlightScope, scope) &&
        entry.inFlightText === draft
      ) {
        return entry.inFlight;
      }
      entry.pendingSyncScope = scope;
      return entry.inFlight;
    }

    const lastSaved = selectConversationDraft(store, scope).lastSavedDraft ?? "";
    if (draft === lastSaved) return Promise.resolve();

    const sentText = draft;
    entry.inFlightScope = scope;
    entry.inFlightText = sentText;
    const run = (async () => {
      const res = await sendValidatedCommand(hostClient, scope, {
        kind: "saveDraft",
        text: sentText,
      });
      const superseded = isSupersededScope(getStore(), scope);
      if (res.ok && !isDisposed() && !superseded) {
        dispatch({ type: "mark_draft_saved", scope, draft: sentText });
      }
      entry.inFlight = null;
      entry.inFlightScope = null;
      entry.inFlightText = null;
      if (isDisposed()) return;
      const followUpScope = entry.pendingSyncScope ?? (!superseded && res.ok ? scope : null);
      entry.pendingSyncScope = null;
      if (followUpScope === null) return;
      const latestStore = getStore();
      if (!canMutateLiveSession(latestStore, followUpScope).ok) return;
      const latestDraft = selectConversationDraft(latestStore, followUpScope).draft;
      const confirmed = selectConversationDraft(latestStore, followUpScope).lastSavedDraft ?? "";
      if (latestDraft !== confirmed) {
        await flush(followUpScope);
      }
    })();
    entry.inFlight = run;
    return run;
  };

  return {
    schedule(scope) {
      if (draftSaveDebounceMs <= 0 || isDisposed() || isSupersededScope(getStore(), scope)) return;
      const entry = getEntry(scope);
      clearTimer(entry);
      entry.timerScope = scope;
      entry.timer = globalThis.setTimeout(() => {
        entry.timer = null;
        entry.timerScope = null;
        void flush(scope);
      }, draftSaveDebounceMs);
    },
    flush,
    syncAfterSubmit(scope) {
      if (isDisposed() || !canMutateLiveSession(getStore(), scope).ok) return Promise.resolve();
      const entry = getEntry(scope);
      clearTimer(entry);
      const store = getStore();
      const draft = selectConversationDraft(store, scope).draft;
      const lastSaved = selectConversationDraft(store, scope).lastSavedDraft ?? "";
      if (entry.inFlight !== null || draft !== lastSaved) {
        return flush(scope);
      }
      return Promise.resolve();
    },
    cancel(scope) {
      if (isSupersededScope(getStore(), scope)) return;
      const entry = entries.get(toConversationKey(scope));
      if (entry && (entry.timerScope === null || isSameSession(entry.timerScope, scope))) {
        clearTimer(entry);
      }
    },
    dispose() {
      for (const entry of entries.values()) clearTimer(entry);
      entries.clear();
    },
  };
}
