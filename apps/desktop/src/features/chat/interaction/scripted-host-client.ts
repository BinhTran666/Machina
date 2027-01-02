import type {
  CatalogQuery,
  CatalogReply,
  CommandFrame,
  EventFrame,
  HostSessionSnapshot,
  SessionError,
  SessionScope,
} from "../../../bindings/bindings";
import type { AgentHostClient, HostResult } from "../session-contract";
import { toSessionKey } from "../session-identity";
import type { SessionSnapshot, SessionSnapshotSource } from "./live-session-types";

type QueueEntry =
  | { readonly kind: "event"; readonly frame: EventFrame }
  | { readonly kind: "error"; readonly error: SessionError };

type Waiter = {
  readonly resolve: (result: HostResult<EventFrame>) => void;
  readonly cleanup: () => void;
};

export type SubmitHandler = (frame: CommandFrame) => Promise<HostResult<void>> | HostResult<void>;

export type SnapshotHandler = (
  scope: SessionScope,
) => Promise<HostResult<SessionSnapshot | null>> | HostResult<SessionSnapshot | null>;

export type HostSnapshotHandler = (
  scope: SessionScope,
) => Promise<HostResult<HostSessionSnapshot>> | HostResult<HostSessionSnapshot>;

export type ScriptedHostClient = AgentHostClient & {
  readonly snapshotSource: SessionSnapshotSource;
  readonly getRecordedCommands: () => readonly CommandFrame[];
  readonly clearRecordedCommands: () => void;
  readonly enqueueEvent: (frame: EventFrame) => void;
  readonly enqueueError: (scope: SessionScope, error: SessionError) => void;
  readonly enqueueEventFor: (targetScope: SessionScope, frame: EventFrame) => void;
  readonly setCatalogReply: (reply: CatalogReply | null) => void;
  readonly setSubmitHandler: (handler: SubmitHandler | null) => void;
  readonly setSnapshot: (scope: SessionScope, snapshot: SessionSnapshot | null) => void;
  readonly setSnapshotHandler: (handler: SnapshotHandler | null) => void;
  readonly setHostSnapshot: (scope: SessionScope, snapshot: HostSessionSnapshot | null) => void;
  readonly setHostSnapshotHandler: (handler: HostSnapshotHandler | null) => void;
  readonly getPendingWaiterCount: (scope: SessionScope) => number;
  readonly onCommandRecorded: (listener: () => void) => () => void;
};

/**
 * Deterministic in-memory AgentHostClient and snapshot source for tests and
 * dev-only interaction fixtures. Never imported by production composition roots.
 */
export function createScriptedHostClient(): ScriptedHostClient {
  const recorded: CommandFrame[] = [];
  const queues = new Map<string, QueueEntry[]>();
  const waiters = new Map<string, Waiter[]>();
  const snapshots = new Map<string, SessionSnapshot>();
  const hostSnapshots = new Map<string, HostSessionSnapshot>();
  const commandListeners = new Set<() => void>();
  let catalogReply: CatalogReply | null = null;
  let submitHandler: SubmitHandler | null = null;
  let snapshotHandler: SnapshotHandler | null = null;
  let hostSnapshotHandler: HostSnapshotHandler | null = null;

  const notifyCommand = () => {
    for (const listener of commandListeners) listener();
  };

  const pushEntry = (key: string, entry: QueueEntry) => {
    const waiting = waiters.get(key);
    if (waiting && waiting.length > 0) {
      const waiter = waiting.shift();
      if (waiting.length === 0) waiters.delete(key);
      if (waiter) {
        waiter.cleanup();
        waiter.resolve(
          entry.kind === "event"
            ? { ok: true, value: entry.frame }
            : { ok: false, error: entry.error },
        );
        return;
      }
    }
    const queue = queues.get(key) ?? [];
    queue.push(entry);
    queues.set(key, queue);
  };

  const snapshotSource: SessionSnapshotSource = {
    async load(scope, signal) {
      if (signal.aborted) return { ok: false, error: "interrupted" };
      if (snapshotHandler) return snapshotHandler(scope);
      const snapshot = snapshots.get(toSessionKey(scope)) ?? null;
      return { ok: true, value: snapshot };
    },
  };

  return {
    snapshotSource,
    getRecordedCommands: () => [...recorded],
    clearRecordedCommands: () => {
      recorded.length = 0;
      notifyCommand();
    },
    enqueueEvent: (frame) => {
      pushEntry(toSessionKey(frame.scope), { kind: "event", frame });
    },
    enqueueEventFor: (targetScope, frame) => {
      pushEntry(toSessionKey(targetScope), { kind: "event", frame });
    },
    enqueueError: (scope, error) => {
      pushEntry(toSessionKey(scope), { kind: "error", error });
    },
    setCatalogReply: (reply) => {
      catalogReply = reply;
    },
    setSubmitHandler: (handler) => {
      submitHandler = handler;
    },
    setSnapshot: (scope, snapshot) => {
      const key = toSessionKey(scope);
      if (snapshot === null) snapshots.delete(key);
      else snapshots.set(key, snapshot);
    },
    setSnapshotHandler: (handler) => {
      snapshotHandler = handler;
    },
    setHostSnapshot: (scope, snapshot) => {
      const key = toSessionKey(scope);
      if (snapshot === null) hostSnapshots.delete(key);
      else hostSnapshots.set(key, snapshot);
    },
    setHostSnapshotHandler: (handler) => {
      hostSnapshotHandler = handler;
    },
    getPendingWaiterCount: (scope) => waiters.get(toSessionKey(scope))?.length ?? 0,
    onCommandRecorded: (listener) => {
      commandListeners.add(listener);
      return () => {
        commandListeners.delete(listener);
      };
    },
    async discover(query: CatalogQuery): Promise<HostResult<CatalogReply>> {
      if (
        !catalogReply ||
        catalogReply.query.attemptId !== query.attemptId ||
        catalogReply.query.worktreeId !== query.worktreeId ||
        catalogReply.query.host.kind !== query.host.kind ||
        (catalogReply.query.host.kind === "wsl" &&
          query.host.kind === "wsl" &&
          catalogReply.query.host.distro !== query.host.distro)
      ) {
        return { ok: false, error: "stale" };
      }
      return { ok: true, value: catalogReply };
    },
    async submit(frame: CommandFrame): Promise<HostResult<void>> {
      recorded.push(frame);
      notifyCommand();
      if (submitHandler) return submitHandler(frame);
      return { ok: true, value: undefined };
    },
    async snapshot(scope: SessionScope): Promise<HostResult<HostSessionSnapshot>> {
      if (hostSnapshotHandler) return hostSnapshotHandler(scope);
      const snapshot = hostSnapshots.get(toSessionKey(scope));
      if (!snapshot) return { ok: false, error: "unsupported" };
      return { ok: true, value: snapshot };
    },
    next(
      scope: SessionScope,
      _after: number,
      signal: AbortSignal,
    ): Promise<HostResult<EventFrame>> {
      if (signal.aborted) return Promise.resolve({ ok: false, error: "interrupted" });
      const key = toSessionKey(scope);
      const queue = queues.get(key);
      if (queue && queue.length > 0) {
        const entry = queue.shift();
        if (queue.length === 0) queues.delete(key);
        if (entry) {
          return Promise.resolve(
            entry.kind === "event"
              ? { ok: true, value: entry.frame }
              : { ok: false, error: entry.error },
          );
        }
      }
      return new Promise<HostResult<EventFrame>>((resolve) => {
        const onAbort = () => {
          const list = waiters.get(key);
          if (list) {
            const idx = list.indexOf(waiter);
            if (idx >= 0) list.splice(idx, 1);
            if (list.length === 0) waiters.delete(key);
          }
          resolve({ ok: false, error: "interrupted" });
        };
        const waiter: Waiter = {
          resolve,
          cleanup: () => {
            signal.removeEventListener("abort", onAbort);
          },
        };
        signal.addEventListener("abort", onAbort, { once: true });
        const list = waiters.get(key) ?? [];
        list.push(waiter);
        waiters.set(key, list);
      });
    },
  };
}
