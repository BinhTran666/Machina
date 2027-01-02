import type {
  ActiveTurnSnapshot,
  Capabilities,
  CatalogEntry,
  CatalogReply,
  CommandFrame,
  EventFrame,
  HostSessionSnapshot,
  SessionError,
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
import { defaultProgrammableEntries, FULL_CAPABILITIES } from "./programmable-host-entries";

export { FULL_CAPABILITIES };

type Deferred<T> = {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason?: unknown) => void;
};

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

type PendingWaiter = {
  readonly requestId: string;
  readonly scopeKey: string;
  readonly after: number;
  readonly deferred: Deferred<EventFrame>;
};

export type ProgrammableTurnHandler = (ctx: {
  readonly frame: CommandFrame;
  readonly push: (scope: SessionScope, event: unknown) => EventFrame;
  readonly pushRaw: (frame: EventFrame) => void;
}) => Promise<void> | void;

export type ProgrammableHostBridge = {
  readonly backend: ControlledTauriBackend;
  readonly pushEvent: (scope: SessionScope, event: unknown) => EventFrame;
  readonly pushRawFrame: (targetScope: SessionScope, frame: EventFrame) => void;
  readonly getCommands: () => readonly CommandFrame[];
  readonly getCommandsByKind: <K extends CommandFrame["command"]["kind"]>(
    kind: K,
  ) => readonly (CommandFrame & {
    readonly command: Extract<CommandFrame["command"], { kind: K }>;
  })[];
  readonly setSubmitError: (error: SessionError | null) => void;
  readonly setDisconnected: (disconnected: boolean) => void;
  readonly setOnCommand: (handler: ProgrammableTurnHandler | null) => void;
  readonly close: () => void;
};

/**
 * Programmable typed Tauri IPC backend for AC2-AC4 E2E tests covering streaming,
 * tool approval denial, structured questions, concurrent cancellation, recovery,
 * stale-attempt rejection, and minimal fifth-provider execution.
 */
export function createProgrammableHostBridge(options?: {
  readonly shellInfo?: ShellInfo | undefined;
  readonly entries?: readonly CatalogEntry[] | undefined;
  readonly onCommand?: ProgrammableTurnHandler | undefined;
}): ProgrammableHostBridge {
  const shellInfo: ShellInfo = options?.shellInfo ?? {
    protocolVersion: 1,
    os: "windows",
    arch: "x86_64",
  };
  const commands: CommandFrame[] = [];
  const eventsByScope = new Map<string, EventFrame[]>();
  const startedConversations = new Set<string>();
  const activeTurnsByConv = new Map<string, ActiveTurnSnapshot | null>();
  const capsByConv = new Map<string, Capabilities>();
  const modelsByConv = new Map<string, HostSessionSnapshot["model"]>();
  const waiters = new Map<string, PendingWaiter>();
  const cancelledIds = new Set<string>();
  let submitError: SessionError | null = null;
  let disconnected = false;
  let onCommand: ProgrammableTurnHandler | null = options?.onCommand ?? null;

  const deliverToWaiters = (scopeKey: string, frame: EventFrame) => {
    for (const [reqId, waiter] of waiters.entries()) {
      if (waiter.scopeKey === scopeKey && waiter.after === frame.sequence - 1) {
        waiters.delete(reqId);
        waiter.deferred.resolve(frame);
      }
    }
  };

  const trackEventState = (convKey: string, frame: EventFrame) => {
    if (frame.event.kind === "ready") {
      capsByConv.set(convKey, frame.event.capabilities);
      modelsByConv.set(convKey, frame.event.model);
    } else if (frame.event.kind === "turn") {
      const upd = frame.event.update;
      if (upd.kind === "completed" || upd.kind === "failed") {
        activeTurnsByConv.set(convKey, null);
      } else if (upd.kind === "delivery" && upd.state === "notSent") {
        activeTurnsByConv.set(convKey, null);
      } else if (upd.kind === "delivery" && upd.state === "acknowledged") {
        activeTurnsByConv.set(convKey, { turn: frame.event.turn, state: "running" });
      }
    }
  };

  const pushEvent = (scope: SessionScope, event: unknown): EventFrame => {
    const key = toSessionKey(scope);
    const list = eventsByScope.get(key) ?? [];
    const frame = decodeEventFrame({ protocolVersion: 1, scope, sequence: list.length + 1, event });
    list.push(frame);
    eventsByScope.set(key, list);
    trackEventState(toConversationKey(scope), frame);
    deliverToWaiters(key, frame);
    return frame;
  };

  const pushRawFrame = (targetScope: SessionScope, frame: EventFrame) => {
    const key = toSessionKey(targetScope);
    for (const [reqId, waiter] of waiters.entries()) {
      if (waiter.scopeKey === key) {
        waiters.delete(reqId);
        waiter.deferred.resolve(frame);
        return;
      }
    }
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
        const reply: CatalogReply = decodeCatalogReply({
          query,
          entries: options?.entries ?? defaultProgrammableEntries(),
        });
        return reply;
      }

      if (command === "agent_host_submit") {
        const frame = decodeCommandFrame(args.frame);
        commands.push(frame);
        if (frame.command.kind === "submit" && submitError !== null) {
          throw submitError;
        }
        const convKey = toConversationKey(frame.scope);
        if (frame.command.kind === "start") {
          if (startedConversations.has(convKey)) throw "conflict";
          startedConversations.add(convKey);
          const caps = frame.scope.providerId === "fifth" ? EMPTY_CAPABILITIES : FULL_CAPABILITIES;
          pushEvent(frame.scope, {
            kind: "ready",
            capabilities: caps,
            model: frame.command.model,
          });
        } else if (frame.command.kind === "resume") {
          if (!startedConversations.has(convKey)) throw "stale";
        } else if (frame.command.kind === "submit" && frame.command.mode !== "queue") {
          activeTurnsByConv.set(convKey, { turn: frame.command.turn, state: "awaitingAck" });
        } else if (frame.command.kind === "stop") {
          activeTurnsByConv.set(convKey, { turn: frame.command.turn, state: "cancelling" });
        }
        if (onCommand) {
          await onCommand({
            frame,
            push: pushEvent,
            pushRaw: (raw) => pushRawFrame(frame.scope, raw),
          });
        }
        return null;
      }

      if (command === "agent_host_snapshot") {
        const scope = decodeSessionScope(args.scope);
        const convKey = toConversationKey(scope);
        if (!startedConversations.has(convKey)) throw "stale";
        const key = toSessionKey(scope);
        const snap: HostSessionSnapshot = {
          protocolVersion: 1,
          scope,
          sequence: (eventsByScope.get(key) ?? []).length,
          capabilities: capsByConv.get(convKey) ?? EMPTY_CAPABILITIES,
          model: modelsByConv.get(convKey) ?? null,
          activeTurn: activeTurnsByConv.get(convKey) ?? null,
        };
        return snap;
      }

      if (command === "agent_host_next") {
        const scope = decodeSessionScope(args.scope);
        const after = typeof args.after === "number" ? args.after : -1;
        const requestId = typeof args.requestId === "string" ? args.requestId : "";
        if (cancelledIds.delete(requestId)) throw "interrupted";
        const key = toSessionKey(scope);
        const list = eventsByScope.get(key) ?? [];
        const existing = list[after];
        if (existing) return existing;
        const deferred = createDeferred<EventFrame>();
        waiters.set(requestId, { requestId, scopeKey: key, after, deferred });
        return deferred.promise;
      }

      throw "unsupported";
    },
  };

  return {
    backend,
    pushEvent,
    pushRawFrame,
    getCommands: () => [...commands],
    getCommandsByKind(kind) {
      return commands.filter(
        (
          cmd,
        ): cmd is CommandFrame & {
          readonly command: Extract<CommandFrame["command"], { kind: typeof kind }>;
        } => cmd.command.kind === kind,
      );
    },
    setSubmitError(err) {
      submitError = err;
    },
    setDisconnected(nextDisconnected) {
      disconnected = nextDisconnected;
      if (nextDisconnected) {
        activeTurnsByConv.clear();
        for (const [reqId, waiter] of waiters.entries()) {
          waiters.delete(reqId);
          waiter.deferred.reject("unavailable");
        }
      }
    },
    setOnCommand(handler) {
      onCommand = handler;
    },
    close() {
      for (const [reqId, waiter] of waiters.entries()) {
        waiters.delete(reqId);
        waiter.deferred.reject("interrupted");
      }
    },
  };
}
