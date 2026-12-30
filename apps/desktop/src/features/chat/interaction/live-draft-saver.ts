import type { SessionScope } from "../../../bindings/bindings";
import type { AgentHostClient } from "../session-contract";
import { toConversationKey } from "../session-identity";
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
  inFlight: Promise<void> | null;
  inFlightText: string | null;
  needsSync: boolean;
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
      entry = { timer: null, inFlight: null, inFlightText: null, needsSync: false };
      entries.set(key, entry);
    }
    return entry;
  };

  const clearTimer = (entry: DraftEntry) => {
    if (entry.timer !== null) {
      globalThis.clearTimeout(entry.timer);
      entry.timer = null;
    }
  };

  const flush = (scope: SessionScope): Promise<void> => {
    const entry = getEntry(scope);
    clearTimer(entry);
    if (isDisposed()) return Promise.resolve();

    const store = getStore();
    if (!canMutateLiveSession(store, scope).ok) return Promise.resolve();

    const draft = selectConversationDraft(store, scope).draft;
    if (entry.inFlight !== null) {
      if (entry.inFlightText === draft) return entry.inFlight;
      entry.needsSync = true;
      return entry.inFlight;
    }

    const lastSaved = selectConversationDraft(store, scope).lastSavedDraft ?? "";
    if (draft === lastSaved) return Promise.resolve();

    const sentText = draft;
    entry.inFlightText = sentText;
    const run = (async () => {
      const res = await sendValidatedCommand(hostClient, scope, {
        kind: "saveDraft",
        text: sentText,
      });
      if (res.ok && !isDisposed() && !isSupersededScope(getStore(), scope)) {
        dispatch({ type: "mark_draft_saved", scope, draft: sentText });
      }
      entry.inFlight = null;
      entry.inFlightText = null;
      if (isDisposed() || isSupersededScope(getStore(), scope)) return;
      const latestStore = getStore();
      const latestDraft = selectConversationDraft(latestStore, scope).draft;
      const shouldFollowUp = entry.needsSync || (res.ok && latestDraft !== sentText);
      entry.needsSync = false;
      if (shouldFollowUp && canMutateLiveSession(latestStore, scope).ok) {
        const confirmed = selectConversationDraft(latestStore, scope).lastSavedDraft ?? "";
        if (latestDraft !== confirmed) {
          await flush(scope);
        }
      }
    })();
    entry.inFlight = run;
    return run;
  };

  return {
    schedule(scope) {
      const entry = getEntry(scope);
      clearTimer(entry);
      if (draftSaveDebounceMs <= 0 || isDisposed() || isSupersededScope(getStore(), scope)) return;
      entry.timer = globalThis.setTimeout(() => {
        entry.timer = null;
        void flush(scope);
      }, draftSaveDebounceMs);
    },
    flush,
    syncAfterSubmit(scope) {
      const entry = getEntry(scope);
      clearTimer(entry);
      if (isDisposed() || !canMutateLiveSession(getStore(), scope).ok) return Promise.resolve();
      const store = getStore();
      const draft = selectConversationDraft(store, scope).draft;
      const lastSaved = selectConversationDraft(store, scope).lastSavedDraft ?? "";
      if (entry.inFlight !== null || draft !== lastSaved) {
        return flush(scope);
      }
      return Promise.resolve();
    },
    cancel(scope) {
      const entry = entries.get(toConversationKey(scope));
      if (entry) clearTimer(entry);
    },
    dispose() {
      for (const entry of entries.values()) clearTimer(entry);
      entries.clear();
    },
  };
}
