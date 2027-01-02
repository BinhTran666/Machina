import type { CommandFrame, EventFrame, SessionScope } from "../bindings/bindings";
import {
  type AgentHostClient,
  decodeCommandFrame,
  decodeEventFrame,
  decodeSessionScope,
  isUncertainDeliveryError,
  type SessionSnapshot,
  type SessionSnapshotRecord,
  type SessionSnapshotSource,
  toConversationKey,
  toSessionKey,
} from "../features/chat";

export const JOURNAL_STORAGE_KEY = "machina.desktop.journal.v1";

type PersistedConversation = {
  readonly scope: SessionScope;
  readonly resumeAfter: number;
  readonly records: readonly SessionSnapshotRecord[];
};

function parseResumeAfter(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 0xffff_ffff
    ? value
    : 0;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readPersistedJournal(storage: Storage | null): Map<string, PersistedConversation> {
  const map = new Map<string, PersistedConversation>();
  if (!storage) return map;
  let parsed: unknown;
  try {
    const raw = storage.getItem(JOURNAL_STORAGE_KEY);
    if (!raw) return map;
    parsed = JSON.parse(raw);
  } catch {
    return new Map();
  }
  if (!isPlainRecord(parsed)) return map;
  for (const [key, entry] of Object.entries(parsed)) {
    if (!isPlainRecord(entry) || !Array.isArray(entry.records)) continue;
    try {
      const scope = decodeSessionScope(entry.scope);
      const records: SessionSnapshotRecord[] = [];
      for (const rec of entry.records) {
        if (!isPlainRecord(rec)) continue;
        if (rec.kind === "intent") {
          records.push({ kind: "intent", frame: decodeCommandFrame(rec.frame) });
        } else if (rec.kind === "event") {
          records.push({ kind: "event", frame: decodeEventFrame(rec.frame) });
        }
      }
      map.set(key, {
        scope,
        resumeAfter: parseResumeAfter(entry.resumeAfter),
        records,
      });
    } catch {
      // reason: skip a corrupted conversation entry without discarding valid cached sessions.
    }
  }
  return map;
}

function writePersistedJournal(
  storage: Storage | null,
  conversations: ReadonlyMap<string, PersistedConversation>,
): void {
  if (!storage) return;
  try {
    const obj: Record<string, PersistedConversation> = {};
    for (const [key, value] of conversations.entries()) {
      obj[key] = value;
    }
    storage.setItem(JOURNAL_STORAGE_KEY, JSON.stringify(obj));
  } catch {
    // reason: storage quota or private mode must not interrupt live session traffic.
  }
}

export type SessionJournalCache = {
  readonly client: AgentHostClient;
  readonly snapshotSource: SessionSnapshotSource;
  readonly clear: () => void;
};

/**
 * Wraps an AgentHostClient to cache validated outbound CommandFrame intents and
 * inbound EventFrame history per conversation so reconnects and reloads restore
 * history, drafts, read-only receipts, and unconfirmed submissions without replay.
 */
export function createSessionJournalCache(
  inner: AgentHostClient,
  options?: {
    readonly storage?: Storage | null | undefined;
    readonly externalSnapshotSource?: SessionSnapshotSource | undefined;
  },
): SessionJournalCache {
  const storage = options?.storage ?? null;
  const externalSnapshotSource = options?.externalSnapshotSource;
  const innerSnapshot = inner.snapshot?.bind(inner);
  const conversations = readPersistedJournal(storage);

  const persist = () => writePersistedJournal(storage, conversations);

  const appendRecord = (scope: SessionScope, record: SessionSnapshotRecord, sequence?: number) => {
    const key = toConversationKey(scope);
    const existing = conversations.get(key);
    const sameAttempt =
      existing !== undefined && toSessionKey(existing.scope) === toSessionKey(scope);
    const nextScope = sequence !== undefined || existing === undefined ? scope : existing.scope;
    const nextResumeAfter =
      sequence !== undefined
        ? sameAttempt
          ? Math.max(existing.resumeAfter, sequence)
          : sequence
        : existing !== undefined
          ? record.kind === "intent" && record.frame.command.kind === "resume"
            ? Math.max(existing.resumeAfter, record.frame.command.after)
            : existing.resumeAfter
          : 0;
    const records = existing ? [...existing.records, record] : [record];
    conversations.set(key, { scope: nextScope, resumeAfter: nextResumeAfter, records });
    persist();
  };

  const removeLastSubmitIntent = (scope: SessionScope, frame: CommandFrame) => {
    const key = toConversationKey(scope);
    const existing = conversations.get(key);
    if (!existing) return;
    if (frame.command.kind !== "submit") return;
    const targetSubId = frame.command.turn.submissionId;
    const nextRecords = existing.records.filter(
      (rec) =>
        !(
          rec.kind === "intent" &&
          rec.frame.command.kind === "submit" &&
          rec.frame.command.turn.submissionId === targetSubId
        ),
    );
    if (nextRecords.length === existing.records.length) return;
    conversations.set(key, { ...existing, records: nextRecords });
    persist();
  };

  const client: AgentHostClient = {
    discover(query) {
      return inner.discover(query);
    },

    async submit(frame) {
      const checked = decodeCommandFrame(frame);
      if (checked.command.kind === "submit") {
        // Persist submit intent before dispatch so interruption yields uncertain delivery.
        appendRecord(checked.scope, { kind: "intent", frame: checked });
        const result = await inner.submit(checked);
        if (!result.ok && !isUncertainDeliveryError(result.error)) {
          removeLastSubmitIntent(checked.scope, checked);
        }
        return result;
      }

      const result = await inner.submit(checked);
      if (result.ok) {
        appendRecord(checked.scope, { kind: "intent", frame: checked });
      }
      return result;
    },

    async next(scope, after, signal) {
      const result = await inner.next(scope, after, signal);
      if (result.ok) {
        const frame: EventFrame = decodeEventFrame(result.value);
        appendRecord(frame.scope, { kind: "event", frame }, frame.sequence);
      }
      return result;
    },
    ...(innerSnapshot
      ? {
          snapshot(scope: SessionScope) {
            return innerSnapshot(decodeSessionScope(scope));
          },
        }
      : {}),
  };

  const snapshotSource: SessionSnapshotSource = {
    supportsResync: externalSnapshotSource !== undefined,
    async load(scope, signal) {
      if (externalSnapshotSource) {
        const external = await externalSnapshotSource.load(scope, signal);
        if (!external.ok || external.value !== null) return external;
      }
      if (signal.aborted) return { ok: false, error: "interrupted" };
      const checked = decodeSessionScope(scope);
      const entry = conversations.get(toConversationKey(checked));
      if (!entry || entry.records.length === 0) {
        return { ok: true, value: null };
      }
      const snapshot: SessionSnapshot = {
        scope: entry.scope,
        resumeAfter: entry.resumeAfter,
        journalOffset: entry.records.length,
        records: entry.records,
      };
      return { ok: true, value: snapshot };
    },
  };

  return {
    client,
    snapshotSource,
    clear() {
      conversations.clear();
      if (storage) {
        try {
          storage.removeItem(JOURNAL_STORAGE_KEY);
        } catch {
          // reason: ignore storage cleanup errors in restricted browser contexts.
        }
      }
    },
  };
}
