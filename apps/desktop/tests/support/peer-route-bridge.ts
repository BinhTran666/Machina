import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type {
  Capabilities,
  CatalogQuery,
  CommandFrame,
  EventFrame,
  SessionScope,
  ShellInfo,
} from "../../src/bindings/bindings";
import {
  decodeCatalogQuery,
  decodeCatalogReply,
  decodeCommandFrame,
  decodeEventFrame,
  decodeSessionScope,
  EMPTY_CAPABILITIES,
  toConversationKey,
  toSessionKey,
} from "../../src/features/chat";
import type { ControlledTauriBackend } from "./desktop-app-page";
import { peerRouteCatalogEntry } from "./programmable-host-entries";

const PEER_SCRIPT = fileURLToPath(
  new URL("../../../../scripts/agent-session/peer.mts", import.meta.url),
);

type Deferred<T> = { promise: Promise<T>; resolve: (v: T) => void; reject: (r?: unknown) => void };

function createDeferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (r?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

type PendingWaiter = { scopeKey: string; after: number; deferred: Deferred<EventFrame> };

export type PeerRouteBridge = {
  readonly backend: ControlledTauriBackend;
  readonly getDeliveredPrompts: () => readonly string[];
  readonly getSubmittedCommands: () => readonly CommandFrame[];
  readonly getDiscoveredQueries: () => readonly CatalogQuery[];
  readonly getCommandOrder: () => readonly string[];
  readonly setDisconnected: (disconnected: boolean) => void;
  readonly close: () => Promise<void>;
};

/**
 * Independent offline test adapter spawning frozen scripts/agent-session/peer.mts
 * over stdio and translating JSON-RPC frames into typed Machina Tauri IPC responses.
 */
export function createPeerRouteBridge(options?: {
  readonly shellInfo?: ShellInfo | undefined;
  readonly modelSelection?: boolean | undefined;
}): PeerRouteBridge {
  const shellInfo: ShellInfo = options?.shellInfo ?? {
    protocolVersion: 1,
    os: "windows",
    arch: "x86_64",
  };
  const caps: Capabilities = {
    ...EMPTY_CAPABILITIES,
    resume: true,
    modelSelection: options?.modelSelection ?? true,
  };
  const peerArgs = process.features.typescript ? [PEER_SCRIPT] : ["--import", "tsx", PEER_SCRIPT];
  const child: ChildProcessWithoutNullStreams = spawn(process.execPath, peerArgs, {
    stdio: ["pipe", "pipe", "pipe"],
    shell: false,
  });

  const delivered: string[] = [];
  const submittedCommands: CommandFrame[] = [];
  const discoveredQueries: CatalogQuery[] = [];
  const commandOrder: string[] = [];
  const eventsByScope = new Map<string, EventFrame[]>();
  const startedConversations = new Set<string>();
  const waiters = new Map<string, PendingWaiter>();
  const cancelledIds = new Set<string>();
  const rpcPending = new Map<number, Deferred<Record<string, unknown>>>();
  let rpcId = 0;
  let peerSessionId: string | null = null;
  let activePrompt: {
    readonly scope: SessionScope;
    readonly turn: Extract<CommandFrame["command"], { kind: "submit" }>["turn"];
  } | null = null;
  let disconnected = false;

  const pushRawEvent = (scope: SessionScope, event: unknown) => {
    const key = toSessionKey(scope);
    const list = eventsByScope.get(key) ?? [];
    const frame = decodeEventFrame({ protocolVersion: 1, scope, sequence: list.length + 1, event });
    list.push(frame);
    eventsByScope.set(key, list);
    for (const [reqId, waiter] of waiters.entries()) {
      if (waiter.scopeKey === key && waiter.after === frame.sequence - 1) {
        waiters.delete(reqId);
        waiter.deferred.resolve(frame);
      }
    }
  };

  createInterface({ input: child.stderr }).on("line", (line) => {
    const trimmed = line.trim();
    if (trimmed.length > 0) delivered.push(trimmed);
  });

  createInterface({ input: child.stdout }).on("line", (line) => {
    const parsed = JSON.parse(line) as Record<string, unknown>;
    if (typeof parsed.id === "number") {
      const pending = rpcPending.get(parsed.id);
      if (pending) {
        rpcPending.delete(parsed.id);
        pending.resolve(parsed);
      }
      return;
    }
    if (parsed.method !== "session/update" || !activePrompt) return;
    const upd = (parsed.params as { readonly update?: Record<string, unknown> } | undefined)
      ?.update;
    if (!upd) return;
    if (upd.sessionUpdate === "tool_call" && typeof upd.toolCallId === "string") {
      pushRawEvent(activePrompt.scope, {
        kind: "turn",
        turn: activePrompt.turn,
        update: {
          kind: "tool",
          toolCallId: upd.toolCallId,
          title: typeof upd.title === "string" ? upd.title : "Inspect",
          status: "completed",
          output: "",
        },
      });
    } else if (upd.sessionUpdate === "agent_message_chunk") {
      const text = (upd.content as { readonly text?: string } | undefined)?.text;
      if (typeof text === "string") {
        pushRawEvent(activePrompt.scope, {
          kind: "turn",
          turn: activePrompt.turn,
          update: { kind: "text", delta: text },
        });
      }
    }
  });

  const sendRpc = (method: string, params: Record<string, unknown>) => {
    rpcId += 1;
    const id = rpcId;
    const deferred = createDeferred<Record<string, unknown>>();
    rpcPending.set(id, deferred);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    return deferred.promise;
  };

  const ensurePeerSession = async () => {
    if (peerSessionId !== null) return peerSessionId;
    await sendRpc("initialize", { protocolVersion: 1 });
    const sid = (
      (await sendRpc("session/new", {})).result as { readonly sessionId?: string } | undefined
    )?.sessionId;
    if (!sid) throw new Error("Peer did not return sessionId");
    return (peerSessionId = sid);
  };

  const backend: ControlledTauriBackend = {
    shellInfo,
    async invoke(command, args) {
      if (command === "agent_host_cancel_next") {
        const requestId = typeof args.requestId === "string" ? args.requestId : "";
        const waiter = waiters.get(requestId);
        if (waiter) {
          waiters.delete(requestId);
          waiter.deferred.reject("interrupted");
        } else if (requestId.length > 0) {
          cancelledIds.add(requestId);
        }
        return null;
      }
      if (disconnected) throw "unavailable";

      if (command === "agent_host_discover") {
        const query = decodeCatalogQuery(args.query);
        discoveredQueries.push(query);
        return decodeCatalogReply({ query, entries: [peerRouteCatalogEntry(caps)] });
      }

      if (command === "agent_host_submit") {
        const frame = decodeCommandFrame(args.frame);
        submittedCommands.push(frame);
        const convKey = toConversationKey(frame.scope);
        if (frame.command.kind === "start") {
          if (startedConversations.has(convKey)) throw "conflict";
          commandOrder.push(`start:begin:${frame.scope.attemptId}`);
          await ensurePeerSession();
          startedConversations.add(convKey);
          pushRawEvent(frame.scope, {
            kind: "ready",
            capabilities: caps,
            model: frame.command.model,
          });
          commandOrder.push(`start:accepted:${frame.scope.attemptId}`);
          return null;
        }
        if (frame.command.kind === "resume") {
          if (!startedConversations.has(convKey)) throw "stale";
          commandOrder.push(`resume:accepted:${frame.scope.attemptId}:${frame.command.after}`);
          return null;
        }
        if (frame.command.kind === "submit") {
          const sid = await ensurePeerSession();
          activePrompt = { scope: frame.scope, turn: frame.command.turn };
          pushRawEvent(frame.scope, {
            kind: "turn",
            turn: frame.command.turn,
            update: { kind: "delivery", state: "acknowledged" },
          });
          const rpcReply = await sendRpc("session/prompt", {
            sessionId: sid,
            prompt: [{ type: "text", text: frame.command.text }],
          });
          const stop = (rpcReply.result as { readonly stopReason?: string } | undefined)
            ?.stopReason;
          pushRawEvent(frame.scope, {
            kind: "turn",
            turn: frame.command.turn,
            update: { kind: "completed", reason: stop === "end_turn" ? "endTurn" : "error" },
          });
          activePrompt = null;
        }
        return null;
      }

      if (command === "agent_host_snapshot") {
        const scope = decodeSessionScope(args.scope);
        const convKey = toConversationKey(scope);
        if (!startedConversations.has(convKey)) throw "stale";
        const key = toSessionKey(scope);
        return {
          protocolVersion: 1,
          scope,
          sequence: (eventsByScope.get(key) ?? []).length,
          capabilities: caps,
          model: null,
          activeTurn: activePrompt ? { turn: activePrompt.turn, state: "running" } : null,
        };
      }
      if (command === "agent_host_next") {
        const scope = decodeSessionScope(args.scope);
        commandOrder.push(`next:${scope.attemptId}:${String(args.after)}`);
        const after = typeof args.after === "number" ? args.after : -1;
        const requestId = typeof args.requestId === "string" ? args.requestId : "";
        if (cancelledIds.delete(requestId)) throw "interrupted";
        const key = toSessionKey(scope);
        const existing = (eventsByScope.get(key) ?? [])[after];
        if (existing) return existing;
        const deferred = createDeferred<EventFrame>();
        waiters.set(requestId, { scopeKey: key, after, deferred });
        return deferred.promise;
      }

      throw "unsupported";
    },
  };

  const rejectAllWaiters = (reason: string) => {
    for (const [reqId, waiter] of waiters.entries()) {
      waiters.delete(reqId);
      waiter.deferred.reject(reason);
    }
  };
  return {
    backend,
    getDeliveredPrompts: () => [...delivered],
    getSubmittedCommands: () => [...submittedCommands],
    getDiscoveredQueries: () => [...discoveredQueries],
    getCommandOrder: () => [...commandOrder],
    setDisconnected(next) {
      disconnected = next;
      if (next) rejectAllWaiters("unavailable");
    },
    async close() {
      rejectAllWaiters("interrupted");
      child.stdin.end();
      await new Promise<void>((r) => {
        child.once("close", () => r());
        child.kill();
      });
    },
  };
}
