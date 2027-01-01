import type {
  Capabilities,
  CatalogEntry,
  CatalogReply,
  CommandFrame,
  EventFrame,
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

export const FULL_CAPABILITIES: Capabilities = {
  resume: true,
  queue: true,
  steer: true,
  permissions: true,
  input: true,
  attachments: true,
  mcp: true,
  modelSelection: true,
  effort: true,
  plans: true,
  context: true,
  childWork: true,
};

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

function defaultEntries(): readonly unknown[] {
  return [
    {
      providerId: "opencode",
      profileId: 1,
      profileLabel: "OpenCode Work",
      installation: "ready",
      cliVersion: "2.4.1",
      account: "unsupported",
      source: "builtIn",
      adapter: "ready",
      adapterVersion: "2.4.1",
      adapterAccount: "unknown",
      capabilities: FULL_CAPABILITIES,
      models: [
        { modelId: "oc-fast", efforts: ["low", "high"] },
        { modelId: "oc-deep", efforts: ["medium", "high"] },
      ],
    },
    {
      providerId: "claude",
      profileId: 2,
      profileLabel: "Claude Team",
      installation: "ready",
      cliVersion: "2.1.357",
      account: "signedIn",
      source: "external",
      adapter: "ready",
      adapterVersion: "1.4.0",
      adapterAccount: "signedIn",
      capabilities: FULL_CAPABILITIES,
      models: [{ modelId: "claude-sonnet", efforts: ["low", "high"] }],
    },
    {
      providerId: "fifth",
      profileId: 9,
      profileLabel: "Minimal Synthetic",
      installation: "ready",
      cliVersion: "0.1.0",
      account: "unsupported",
      source: "external",
      adapter: "ready",
      adapterVersion: "0.1.0",
      adapterAccount: "unknown",
      capabilities: EMPTY_CAPABILITIES,
      models: [],
    },
  ];
}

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

  const pushEvent = (scope: SessionScope, event: unknown): EventFrame => {
    const key = toSessionKey(scope);
    const list = eventsByScope.get(key) ?? [];
    const frame = decodeEventFrame({ protocolVersion: 1, scope, sequence: list.length + 1, event });
    list.push(frame);
    eventsByScope.set(key, list);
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
          entries: options?.entries ?? defaultEntries(),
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
