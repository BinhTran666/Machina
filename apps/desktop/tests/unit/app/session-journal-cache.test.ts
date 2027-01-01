import { describe, expect, it } from "vitest";
import { createSessionJournalCache } from "../../../src/app/session-journal-cache";
import type {
  CommandFrame,
  EventFrame,
  SessionError,
  SessionScope,
} from "../../../src/bindings/bindings";
import {
  type AgentHostClient,
  decodeCommandFrame,
  decodeEventFrame,
  decodeSessionScope,
  EMPTY_CAPABILITIES,
} from "../../../src/features/chat";
import { foldSessionSnapshot } from "../../../src/features/chat/interaction/live-snapshot-folding";

function createMemoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    clear() {
      data.clear();
    },
    getItem(key: string) {
      return data.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(data.keys())[index] ?? null;
    },
    removeItem(key: string) {
      data.delete(key);
    },
    setItem(key: string, value: string) {
      data.set(key, value);
    },
  };
}

const SCOPE_A1: SessionScope = decodeSessionScope({
  host: { kind: "windows" },
  worktreeId: "Oak/a",
  providerId: "opencode",
  profileId: 1,
  sessionId: "session-1",
  attemptId: "a1",
});

const SCOPE_A2: SessionScope = decodeSessionScope({
  ...SCOPE_A1,
  attemptId: "a2",
});

describe("createSessionJournalCache", () => {
  it("persists completed turns, drafts, expired open approvals, and uncertain submit intents across reload without replay", async () => {
    const storage = createMemoryStorage();
    const events: EventFrame[] = [
      decodeEventFrame({
        protocolVersion: 1,
        scope: SCOPE_A1,
        sequence: 1,
        event: {
          kind: "ready",
          capabilities: { ...EMPTY_CAPABILITIES, permissions: true },
          model: null,
        },
      }),
      decodeEventFrame({
        protocolVersion: 1,
        scope: SCOPE_A1,
        sequence: 2,
        event: {
          kind: "turn",
          turn: { turnId: "t1", submissionId: "s1" },
          update: { kind: "text", delta: "reply-1" },
        },
      }),
      decodeEventFrame({
        protocolVersion: 1,
        scope: SCOPE_A1,
        sequence: 3,
        event: {
          kind: "turn",
          turn: { turnId: "t1", submissionId: "s1" },
          update: {
            kind: "permissionRequested",
            requestId: "req-1",
            toolCallId: "tool-1",
            action: "Edit file",
            target: "src/lib.rs",
          },
        },
      }),
    ];

    let submitError: SessionError | null = null;
    const inner: AgentHostClient = {
      async discover() {
        return { ok: false, error: "unsupported" };
      },
      async submit() {
        return submitError ? { ok: false, error: submitError } : { ok: true, value: undefined };
      },
      async next() {
        const next = events.shift();
        return next ? { ok: true, value: next } : { ok: false, error: "unavailable" };
      },
    };

    const cache1 = createSessionJournalCache(inner, { storage });
    const ac = new AbortController();

    const submitT1: CommandFrame = decodeCommandFrame({
      protocolVersion: 1,
      scope: SCOPE_A1,
      command: {
        kind: "submit",
        turn: { turnId: "t1", submissionId: "s1" },
        mode: "send",
        text: "first",
        attachments: [],
      },
    });
    expect(await cache1.client.submit(submitT1)).toEqual({ ok: true, value: undefined });
    expect((await cache1.client.next(SCOPE_A1, 0, ac.signal)).ok).toBe(true);
    expect((await cache1.client.next(SCOPE_A1, 1, ac.signal)).ok).toBe(true);
    expect((await cache1.client.next(SCOPE_A1, 2, ac.signal)).ok).toBe(true);

    // Save draft, then simulate an interrupted submission on t2 (uncertain delivery).
    await cache1.client.submit(
      decodeCommandFrame({
        protocolVersion: 1,
        scope: SCOPE_A1,
        command: { kind: "saveDraft", text: "unsent draft" },
      }),
    );

    submitError = "interrupted";
    const interruptedT2: CommandFrame = decodeCommandFrame({
      protocolVersion: 1,
      scope: SCOPE_A1,
      command: {
        kind: "submit",
        turn: { turnId: "t2", submissionId: "s2" },
        mode: "send",
        text: "ambiguous write",
        attachments: [],
      },
    });
    expect(await cache1.client.submit(interruptedT2)).toEqual({ ok: false, error: "interrupted" });

    // Confirmed non-delivery ("unavailable") must NOT be retained as uncertain delivery.
    submitError = "unavailable";
    await cache1.client.submit(
      decodeCommandFrame({
        protocolVersion: 1,
        scope: SCOPE_A1,
        command: {
          kind: "submit",
          turn: { turnId: "t3", submissionId: "s3" },
          mode: "send",
          text: "not sent",
          attachments: [],
        },
      }),
    );

    // Cold reload into a fresh cache instance targeting new attempt a2.
    const cache2 = createSessionJournalCache(inner, { storage });
    const loaded = await cache2.snapshotSource.load(SCOPE_A2, ac.signal);
    expect(loaded.ok).toBe(true);
    if (!loaded.ok || loaded.value === null) throw new Error("Expected persisted snapshot");

    const folded = foldSessionSnapshot(SCOPE_A2, loaded.value);
    expect(folded.rejected).toBe(false);
    expect(folded.snapshotDraft).toBe("unsent draft");
    expect(folded.state.pending).toBeNull();
    expect(folded.state.turns.map((t) => t.turn.turnId)).toEqual(["t1", "t2"]);
    expect(folded.state.turns[0]?.receipts).toEqual([
      expect.objectContaining({ requestId: "req-1", status: "expired" }),
    ]);
    expect(folded.state.turns[1]?.status).toBe("uncertain_delivery");
    expect(folded.state.turns[1]?.sealed).toBe(true);
    expect(folded.state.notice.kind).toBe("uncertain_delivery");
  });

  it("preserves prior resumeAfter across reload without intervening live frames on the intermediate attempt", async () => {
    const storage = createMemoryStorage();
    const scopeA3 = decodeSessionScope({ ...SCOPE_A1, attemptId: "a3" });
    const events: EventFrame[] = [
      decodeEventFrame({
        protocolVersion: 1,
        scope: SCOPE_A1,
        sequence: 1,
        event: {
          kind: "ready",
          capabilities: { ...EMPTY_CAPABILITIES, resume: true },
          model: null,
        },
      }),
      decodeEventFrame({
        protocolVersion: 1,
        scope: SCOPE_A1,
        sequence: 2,
        event: {
          kind: "turn",
          turn: { turnId: "t1", submissionId: "s1" },
          update: { kind: "completed", reason: "endTurn" },
        },
      }),
    ];
    const inner: AgentHostClient = {
      async discover() {
        return { ok: false, error: "unsupported" };
      },
      async submit() {
        return { ok: true, value: undefined };
      },
      async next() {
        const next = events.shift();
        return next ? { ok: true, value: next } : { ok: false, error: "unavailable" };
      },
    };

    const cache1 = createSessionJournalCache(inner, { storage });
    const ac = new AbortController();
    await cache1.client.next(SCOPE_A1, 0, ac.signal);
    await cache1.client.next(SCOPE_A1, 1, ac.signal);

    // Reload #1 into a2 records Resume(a2, after: 2) with ZERO live events on a2.
    const cache2 = createSessionJournalCache(inner, { storage });
    const snapA2 = await cache2.snapshotSource.load(SCOPE_A2, ac.signal);
    expect(snapA2.ok && snapA2.value?.resumeAfter).toBe(2);
    await cache2.client.submit(
      decodeCommandFrame({
        protocolVersion: 1,
        scope: SCOPE_A2,
        command: { kind: "resume", after: 2 },
      }),
    );

    // Reload #2 into a3 still sees resumeAfter === 2 and scope === a1 (never reset to 0).
    const cache3 = createSessionJournalCache(inner, { storage });
    const snapA3 = await cache3.snapshotSource.load(scopeA3, ac.signal);
    expect(snapA3.ok).toBe(true);
    if (!snapA3.ok || snapA3.value === null) throw new Error("Expected snapshot on second reload");
    expect(snapA3.value.resumeAfter).toBe(2);
    expect(snapA3.value.scope.attemptId).toBe("a1");
  });
});
