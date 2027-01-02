import { describe, expect, it, vi } from "vitest";
import fixture from "../../../../../../tests/compatibility/agent-sessions-v1.json";
import type {
  CatalogQuery,
  CommandFrame,
  EventFrame,
  SessionError,
  SessionScope,
} from "../../../../src/bindings/bindings";
import type { AgentHostClient } from "../../../../src/features/chat";
import {
  decodeCatalogQuery,
  decodeCatalogReply,
  decodeCommandFrame,
  decodeEventFrame,
  decodeSessionScope,
} from "../../../../src/features/chat";
import {
  createTauriHostClient,
  mapInvokeError,
  parseSessionError,
  type HostCommandName,
  type HostInvokeFn,
} from "../../../../src/features/chat/host-client";

type RecordedCall = {
  readonly command: HostCommandName;
  readonly args: Readonly<Record<string, unknown>>;
};

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function callInvalidDiscover(client: AgentHostClient, bad: unknown) {
  // @ts-expect-error -- verifying runtime outbound validation rejects malformed queries
  return client.discover(bad);
}

function callInvalidSubmit(client: AgentHostClient, bad: unknown) {
  // @ts-expect-error -- verifying runtime outbound validation rejects malformed command frames
  return client.submit(bad);
}

function callInvalidNext(
  client: AgentHostClient,
  scope: unknown,
  after: number,
  signal: AbortSignal,
) {
  // @ts-expect-error -- verifying runtime outbound validation rejects malformed scopes
  return client.next(scope, after, signal);
}

const baseCatalogQuery = decodeCatalogQuery(fixture.catalog.query);
const baseCatalogReply = decodeCatalogReply(fixture.catalog);
const richScope = decodeSessionScope(fixture.rich.scope);
const windowsScope: SessionScope = decodeSessionScope(fixture.minimal.scope);

function makeSampleEvent(scope: SessionScope, sequence: number, delta: string): EventFrame {
  return decodeEventFrame({
    protocolVersion: 1,
    scope,
    sequence,
    event: {
      kind: "turn",
      turn: { turnId: "t1", submissionId: "s1" },
      update: { kind: "text", delta },
    },
  });
}

function makeDraftFrame(scope: SessionScope, text: string): CommandFrame {
  return decodeCommandFrame({
    protocolVersion: 1,
    scope,
    command: { kind: "saveDraft", text },
  });
}

describe("createTauriHostClient", () => {
  it("fails closed with unavailable and zero invoke calls outside Tauri shell", async () => {
    const calls: RecordedCall[] = [];
    const invoke: HostInvokeFn = async (command, args) => {
      calls.push({ command, args });
      return null;
    };
    const client = createTauriHostClient({ invoke, isAvailable: () => false });
    const ac = new AbortController();

    expect(await client.discover(baseCatalogQuery)).toEqual({ ok: false, error: "unavailable" });
    expect(await client.submit(makeDraftFrame(richScope, "draft"))).toEqual({
      ok: false,
      error: "unavailable",
    });
    expect(await client.next(richScope, 0, ac.signal)).toEqual({
      ok: false,
      error: "unavailable",
    });
    expect(calls).toHaveLength(0);
  });

  it("replays the compatibility catalog and full rich trace over exact IPC commands", async () => {
    const calls: RecordedCall[] = [];
    const queuedEvents: EventFrame[] = [];
    const invoke: HostInvokeFn = async (command, args) => {
      calls.push({ command, args });
      switch (command) {
        case "agent_host_discover":
          return baseCatalogReply;
        case "agent_host_submit":
          return null;
        case "agent_host_next": {
          const next = queuedEvents.shift();
          if (!next) throw new Error("unexpected empty event queue");
          return next;
        }
        case "agent_host_cancel_next":
          return null;
        case "agent_host_snapshot":
          return null;
      }
    };
    let reqCounter = 0;
    const client = createTauriHostClient({
      invoke,
      isAvailable: () => true,
      nextRequestId: () => `req-${++reqCounter}`,
    });

    const catalogRes = await client.discover(baseCatalogQuery);
    expect(catalogRes).toEqual({ ok: true, value: baseCatalogReply });
    expect(calls[0]).toEqual({
      command: "agent_host_discover",
      args: { query: baseCatalogQuery },
    });

    let after = 0;
    const ac = new AbortController();
    const deltas: string[] = [];
    for (const step of fixture.rich.steps) {
      const cmdFrame = decodeCommandFrame({
        protocolVersion: fixture.protocolVersion,
        scope: richScope,
        command: step.command,
      });
      const submitRes = await client.submit(cmdFrame);
      expect(submitRes).toEqual({ ok: true, value: undefined });
      expect(calls.at(-1)).toEqual({
        command: "agent_host_submit",
        args: { frame: cmdFrame },
      });

      for (const entry of step.events) {
        queuedEvents.push(
          decodeEventFrame({
            protocolVersion: fixture.protocolVersion,
            scope: richScope,
            ...entry,
          }),
        );
        const evRes = await client.next(richScope, after, ac.signal);
        expect(evRes.ok).toBe(true);
        if (!evRes.ok) throw new Error("expected event frame");
        expect(evRes.value.sequence).toBe(after + 1);
        expect(evRes.value.event).toEqual(entry.event);
        expect(calls.at(-1)).toEqual({
          command: "agent_host_next",
          args: { scope: richScope, after, requestId: `req-${after + 1}` },
        });
        after = evRes.value.sequence;
        if (evRes.value.event.kind === "turn" && evRes.value.event.update.kind === "text") {
          deltas.push(evRes.value.event.update.delta);
        }
      }
    }
    expect(after).toBe(15);
    expect(deltas.join("")).toBe("Unchanged.Edit denied.");
  });

  it("rejects malformed outbound queries, command frames and cursors before IPC", async () => {
    const calls: RecordedCall[] = [];
    const invoke: HostInvokeFn = async (command, args) => {
      calls.push({ command, args });
      return null;
    };
    const client = createTauriHostClient({ invoke, isAvailable: () => true });
    const ac = new AbortController();

    for (const badQuery of [
      { ...baseCatalogQuery, protocolVersion: 2 },
      { ...baseCatalogQuery, host: { kind: "wsl" } },
      { ...baseCatalogQuery, attemptId: "   " },
      { ...baseCatalogQuery, extra: true },
    ]) {
      expect(await callInvalidDiscover(client, badQuery)).toEqual({
        ok: false,
        error: "invalid",
      });
    }

    for (const badFrame of [
      { protocolVersion: 2, scope: richScope, command: { kind: "saveDraft", text: "x" } },
      { protocolVersion: 1, scope: richScope, command: { kind: "runShell" } },
      {
        protocolVersion: 1,
        scope: richScope,
        command: { kind: "saveDraft", text: "x", extra: 1 },
      },
      {
        protocolVersion: 1,
        scope: { ...richScope, profileId: 0 },
        command: { kind: "saveDraft", text: "x" },
      },
      {
        protocolVersion: 1,
        scope: { ...richScope, sessionId: "" },
        command: { kind: "saveDraft", text: "x" },
      },
    ]) {
      expect(await callInvalidSubmit(client, badFrame)).toEqual({
        ok: false,
        error: "invalid",
      });
    }

    for (const badAfter of [-1, 0.5, 0xffff_ffff, 2 ** 32]) {
      expect(await client.next(richScope, badAfter, ac.signal)).toEqual({
        ok: false,
        error: "invalid",
      });
    }
    expect(
      await callInvalidNext(client, { ...richScope, host: { kind: "wsl" } }, 0, ac.signal),
    ).toEqual({
      ok: false,
      error: "invalid",
    });
    expect(calls).toHaveLength(0);
  });

  it("rejects mismatched catalog replies, wrong-host or out-of-order events, and malformed responses", async () => {
    let reply: unknown = baseCatalogReply;
    const invoke: HostInvokeFn = async () => reply;
    const client = createTauriHostClient({ invoke, isAvailable: () => true });
    const ac = new AbortController();

    const mismatchedQueries: CatalogQuery[] = [
      { ...baseCatalogQuery, host: { kind: "windows" } },
      {
        ...baseCatalogQuery,
        worktreeId: decodeSessionScope({ ...richScope, worktreeId: "Other/b" }).worktreeId,
      },
      {
        ...baseCatalogQuery,
        attemptId: decodeSessionScope({ ...richScope, attemptId: "other-p" }).attemptId,
      },
    ];
    for (const query of mismatchedQueries) {
      reply = { query, entries: [] };
      expect(await client.discover(baseCatalogQuery)).toEqual({ ok: false, error: "stale" });
    }

    reply = { query: { ...baseCatalogQuery, protocolVersion: 2 }, entries: [] };
    expect(await client.discover(baseCatalogQuery)).toEqual({ ok: false, error: "invalid" });

    reply = makeSampleEvent(windowsScope, 1, "wrong host");
    expect(await client.next(richScope, 0, ac.signal)).toEqual({ ok: false, error: "stale" });

    reply = makeSampleEvent(
      decodeSessionScope({ ...richScope, attemptId: "a2" }),
      1,
      "wrong attempt",
    );
    expect(await client.next(richScope, 0, ac.signal)).toEqual({ ok: false, error: "stale" });

    reply = makeSampleEvent(
      decodeSessionScope({ ...richScope, host: { kind: "wsl", distro: "Debian" } }),
      1,
      "wrong distro",
    );
    expect(await client.next(richScope, 0, ac.signal)).toEqual({ ok: false, error: "stale" });

    reply = makeSampleEvent(richScope, 2, "gap");
    expect(await client.next(richScope, 0, ac.signal)).toEqual({ ok: false, error: "stale" });

    reply = makeSampleEvent(richScope, 1, "duplicate");
    expect(await client.next(richScope, 1, ac.signal)).toEqual({ ok: false, error: "stale" });

    reply = {
      protocolVersion: 2,
      scope: richScope,
      sequence: 1,
      event: { kind: "error", error: "stale" },
    };
    expect(await client.next(richScope, 0, ac.signal)).toEqual({ ok: false, error: "invalid" });

    reply = {
      protocolVersion: 1,
      scope: richScope,
      sequence: 1,
      event: { kind: "ready", model: null, capabilities: { steer: "yes" } },
    };
    expect(await client.next(richScope, 0, ac.signal)).toEqual({ ok: false, error: "invalid" });
  });

  it("maps SessionError and ACL rejections without leaking secrets or canary text", async () => {
    const allErrors: SessionError[] = [
      "invalid",
      "stale",
      "unsupported",
      "unavailable",
      "authenticationRequired",
      "interrupted",
      "conflict",
      "timeout",
    ];
    for (const err of allErrors) {
      expect(parseSessionError(err)).toBe(err);
      expect(mapInvokeError(err)).toBe(err);
    }
    expect(parseSessionError("unknownCode")).toBeNull();
    expect(mapInvokeError({ error: "stale" })).toBe("stale");
    expect(mapInvokeError({ code: "interrupted" })).toBe("interrupted");
    expect(mapInvokeError("request timed out CANARY_TIMEOUT_9")).toBe("timeout");
    expect(mapInvokeError("invalid args for command CANARY_ARG_9")).toBe("invalid");
    expect(mapInvokeError(new Error("permission denied CANARY_PERM_9"))).toBe(
      "authenticationRequired",
    );
    expect(mapInvokeError("opaque failure CANARY_SECRET_123")).toBe("unavailable");

    const invoke: HostInvokeFn = async () => {
      throw "agent_host_submit not allowed on webview preview CANARY_SECRET_123";
    };
    const client = createTauriHostClient({ invoke, isAvailable: () => true });
    const res = await client.submit(makeDraftFrame(richScope, "CANARY_BODY_456"));
    expect(res).toEqual({ ok: false, error: "authenticationRequired" });
    expect(JSON.stringify(res)).not.toContain("CANARY_SECRET_123");
    expect(JSON.stringify(res)).not.toContain("CANARY_BODY_456");
  });

  it("never auto-replays submit on interruption and supports disconnect catch-up and stale resync", async () => {
    let submitCount = 0;
    let nextCall = 0;
    const invoke: HostInvokeFn = async (command) => {
      if (command === "agent_host_submit") {
        submitCount += 1;
        throw submitCount === 1 ? "interrupted" : "unavailable";
      }
      if (command === "agent_host_next") {
        nextCall += 1;
        if (nextCall === 1) return makeSampleEvent(richScope, 1, "one");
        if (nextCall === 2) return makeSampleEvent(richScope, 2, "two");
        if (nextCall === 3) throw "unavailable";
        if (nextCall === 4) return makeSampleEvent(richScope, 3, "three");
        if (nextCall === 5) return makeSampleEvent(richScope, 4, "four");
        throw "stale";
      }
      return null;
    };
    const client = createTauriHostClient({ invoke, isAvailable: () => true });
    const ac = new AbortController();

    expect(await client.submit(makeDraftFrame(richScope, "first"))).toEqual({
      ok: false,
      error: "interrupted",
    });
    expect(submitCount).toBe(1);
    expect(await client.submit(makeDraftFrame(richScope, "second"))).toEqual({
      ok: false,
      error: "unavailable",
    });
    expect(submitCount).toBe(2);

    expect(await client.next(richScope, 0, ac.signal)).toMatchObject({
      ok: true,
      value: { sequence: 1 },
    });
    expect(await client.next(richScope, 1, ac.signal)).toMatchObject({
      ok: true,
      value: { sequence: 2 },
    });
    expect(await client.next(richScope, 2, ac.signal)).toEqual({
      ok: false,
      error: "unavailable",
    });
    expect(await client.next(richScope, 2, ac.signal)).toMatchObject({
      ok: true,
      value: { sequence: 3 },
    });
    expect(await client.next(richScope, 3, ac.signal)).toMatchObject({
      ok: true,
      value: { sequence: 4 },
    });
    expect(await client.next(richScope, 4, ac.signal)).toEqual({ ok: false, error: "stale" });
  });

  it("handles pre-aborted signal with zero IPC and cancels only the aborted in-flight next", async () => {
    const calls: RecordedCall[] = [];
    const cancelledIds: string[] = [];
    const firstDeferred = createDeferred<EventFrame>();
    const siblingDeferred = createDeferred<EventFrame>();
    const siblingScope = decodeSessionScope({ ...richScope, sessionId: "sibling" });

    const invoke: HostInvokeFn = (command, args) => {
      calls.push({ command, args });
      if (command === "agent_host_cancel_next") {
        if (typeof args.requestId === "string") cancelledIds.push(args.requestId);
        return Promise.resolve(null);
      }
      if (command === "agent_host_next") {
        return args.requestId === "n-first" ? firstDeferred.promise : siblingDeferred.promise;
      }
      return Promise.resolve(null);
    };

    const ids = ["n-first", "n-sibling"];
    const client = createTauriHostClient({
      invoke,
      isAvailable: () => true,
      nextRequestId: () => ids.shift() ?? "n-extra",
    });

    const preAborted = new AbortController();
    preAborted.abort();
    expect(await client.next(richScope, 0, preAborted.signal)).toEqual({
      ok: false,
      error: "interrupted",
    });
    expect(calls).toHaveLength(0);

    const firstAc = new AbortController();
    const siblingAc = new AbortController();
    const firstPromise = client.next(richScope, 0, firstAc.signal);
    const siblingPromise = client.next(siblingScope, 0, siblingAc.signal);

    firstAc.abort();
    expect(await firstPromise).toEqual({ ok: false, error: "interrupted" });
    expect(cancelledIds).toEqual(["n-first"]);

    firstDeferred.reject("interrupted");
    const siblingEvent = makeSampleEvent(siblingScope, 1, "alive");
    siblingDeferred.resolve(siblingEvent);
    expect(await siblingPromise).toEqual({ ok: true, value: siblingEvent });
  });
});

type RetainedWaiter = {
  readonly scope: SessionScope;
  readonly deferred: ReturnType<typeof createDeferred<EventFrame>>;
};

function createRetainedBridge() {
  const active = new Map<string, RetainedWaiter>();
  const early: string[] = [];
  const nextIds: string[] = [];

  const invoke: HostInvokeFn = (command, args) => {
    if (command === "agent_host_next") {
      const requestId = typeof args.requestId === "string" ? args.requestId : "";
      const scope = decodeSessionScope(args.scope);
      nextIds.push(requestId);
      const earlyIdx = early.indexOf(requestId);
      if (earlyIdx !== -1) {
        early.splice(earlyIdx, 1);
        return Promise.reject("interrupted");
      }
      if (active.has(requestId)) {
        return Promise.reject("conflict");
      }
      const deferred = createDeferred<EventFrame>();
      active.set(requestId, { scope, deferred });
      return deferred.promise.finally(() => {
        const current = active.get(requestId);
        if (current?.deferred === deferred) active.delete(requestId);
      });
    }
    if (command === "agent_host_cancel_next") {
      const requestId = typeof args.requestId === "string" ? args.requestId : "";
      const waiter = active.get(requestId);
      if (waiter) {
        active.delete(requestId);
        waiter.deferred.reject("interrupted");
      } else if (!early.includes(requestId)) {
        early.push(requestId);
      }
      return Promise.resolve(null);
    }
    return Promise.resolve(null);
  };

  return {
    invoke,
    nextIds,
    active,
    early,
    resolve(requestId: string, sequence: number, delta: string) {
      const waiter = active.get(requestId);
      if (!waiter) throw new Error(`missing active waiter ${requestId}`);
      waiter.deferred.resolve(makeSampleEvent(waiter.scope, sequence, delta));
    },
    cancel(requestId: string) {
      return invoke("agent_host_cancel_next", { requestId });
    },
  };
}

async function loadFreshDefaultClient(invoke: HostInvokeFn): Promise<AgentHostClient> {
  vi.resetModules();
  const mod = await import("../../../../src/features/chat/host-client");
  return mod.createTauriHostClient({ invoke, isAvailable: () => true });
}

describe("createTauriHostClient across independent page reloads", () => {
  it("avoids conflict against an old pending wait, supports own cancel, and isolates siblings", async () => {
    const bridge = createRetainedBridge();
    const page1Scope = decodeSessionScope({ ...richScope, sessionId: "page1" });
    const page2Scope = decodeSessionScope({ ...richScope, sessionId: "page2" });
    const siblingScope = decodeSessionScope({ ...richScope, sessionId: "sibling" });

    const page1Client = await loadFreshDefaultClient(bridge.invoke);
    const page1Ac = new AbortController();
    const page1Promise = page1Client.next(page1Scope, 0, page1Ac.signal);
    const page1ReqId = bridge.nextIds[0];
    expect(page1ReqId).toBeDefined();

    const page2Client = await loadFreshDefaultClient(bridge.invoke);
    const page2FirstAc = new AbortController();
    const siblingAc = new AbortController();
    const page2FirstPromise = page2Client.next(page2Scope, 0, page2FirstAc.signal);
    const siblingPromise = page2Client.next(siblingScope, 0, siblingAc.signal);

    const page2FirstReqId = bridge.nextIds[1];
    const siblingReqId = bridge.nextIds[2];
    expect(page2FirstReqId).toBeDefined();
    expect(siblingReqId).toBeDefined();
    expect(page2FirstReqId).not.toBe(page1ReqId);

    bridge.resolve(page2FirstReqId ?? "", 1, "fresh");
    expect(await page2FirstPromise).toEqual({
      ok: true,
      value: makeSampleEvent(page2Scope, 1, "fresh"),
    });

    const page2CancelAc = new AbortController();
    const page2CancelPromise = page2Client.next(page2Scope, 1, page2CancelAc.signal);
    const page2CancelReqId = bridge.nextIds[3];
    expect(page2CancelReqId).toBeDefined();
    page2CancelAc.abort();
    expect(await page2CancelPromise).toEqual({ ok: false, error: "interrupted" });

    bridge.resolve(siblingReqId ?? "", 1, "sibling-alive");
    expect(await siblingPromise).toEqual({
      ok: true,
      value: makeSampleEvent(siblingScope, 1, "sibling-alive"),
    });

    page1Ac.abort();
    expect(await page1Promise).toEqual({ ok: false, error: "interrupted" });
  });

  it("ignores delayed cancel after completion from prior page while keeping genuine early cancel", async () => {
    const bridge = createRetainedBridge();
    const page1Scope = decodeSessionScope({ ...richScope, sessionId: "old-session" });
    const page2Scope = decodeSessionScope({ ...richScope, sessionId: "new-session" });
    const siblingScope = decodeSessionScope({ ...richScope, sessionId: "sibling" });

    const page1Client = await loadFreshDefaultClient(bridge.invoke);
    const page1Ac = new AbortController();
    const page1Promise = page1Client.next(page1Scope, 0, page1Ac.signal);
    const page1ReqId = bridge.nextIds[0] ?? "";
    bridge.resolve(page1ReqId, 1, "completed");
    expect(await page1Promise).toEqual({
      ok: true,
      value: makeSampleEvent(page1Scope, 1, "completed"),
    });

    await bridge.cancel(page1ReqId);

    const page2Client = await loadFreshDefaultClient(bridge.invoke);
    const page2Ac = new AbortController();
    const siblingAc = new AbortController();
    const page2Promise = page2Client.next(page2Scope, 0, page2Ac.signal);
    const siblingPromise = page2Client.next(siblingScope, 0, siblingAc.signal);

    const page2ReqId = bridge.nextIds[1] ?? "";
    const siblingReqId = bridge.nextIds[2] ?? "";
    expect(page2ReqId).not.toBe(page1ReqId);

    bridge.resolve(page2ReqId, 1, "unaffected");
    expect(await page2Promise).toEqual({
      ok: true,
      value: makeSampleEvent(page2Scope, 1, "unaffected"),
    });

    bridge.resolve(siblingReqId, 1, "sibling-ok");
    expect(await siblingPromise).toEqual({
      ok: true,
      value: makeSampleEvent(siblingScope, 1, "sibling-ok"),
    });

    const genuineEarlyId = "genuine-early-id";
    await bridge.cancel(genuineEarlyId);
    const beforeCount = bridge.nextIds.length;
    await expect(
      bridge.invoke("agent_host_next", {
        scope: page2Scope,
        after: 1,
        requestId: genuineEarlyId,
      }),
    ).rejects.toBe("interrupted");
    expect(bridge.nextIds.length).toBe(beforeCount + 1);
  });

  it("validates read-only host snapshot calls and rejects mismatched scope or malformed payloads", async () => {
    const calls: RecordedCall[] = [];
    let reply: unknown = fixture.snapshots.running;
    const invoke: HostInvokeFn = async (command, args) => {
      calls.push({ command, args });
      return reply;
    };

    const offline = createTauriHostClient({ invoke, isAvailable: () => false });
    expect(await offline.snapshot?.(richScope)).toEqual({ ok: false, error: "unavailable" });
    expect(calls).toHaveLength(0);

    const client = createTauriHostClient({ invoke, isAvailable: () => true });
    // @ts-expect-error -- verifying runtime outbound validation rejects malformed scopes
    expect(await client.snapshot?.({ ...richScope, host: { kind: "wsl" } })).toEqual({
      ok: false,
      error: "invalid",
    });
    expect(calls).toHaveLength(0);

    expect(await client.snapshot?.(richScope)).toEqual({
      ok: true,
      value: fixture.snapshots.running,
    });
    expect(calls[0]).toEqual({ command: "agent_host_snapshot", args: { scope: richScope } });

    reply = {
      ...fixture.snapshots.running,
      scope: { ...richScope, attemptId: "a2" },
    };
    expect(await client.snapshot?.(richScope)).toEqual({ ok: false, error: "stale" });

    reply = {
      ...fixture.snapshots.running,
      scope: { ...richScope, sessionId: "other" },
    };
    expect(await client.snapshot?.(richScope)).toEqual({ ok: false, error: "stale" });

    reply = { ...fixture.snapshots.running, protocolVersion: 2 };
    expect(await client.snapshot?.(richScope)).toEqual({ ok: false, error: "invalid" });
  });
});
