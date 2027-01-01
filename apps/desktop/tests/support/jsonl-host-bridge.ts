import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { ShellInfo } from "../../src/bindings/bindings";
import type { ControlledTauriBackend } from "./desktop-app-page";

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

export type JsonlInvokeTraceEntry = {
  readonly id: number;
  readonly cmd: string;
  readonly body: Readonly<Record<string, unknown>>;
  readonly phase: "sent" | "ok" | "error";
};

export type JsonlStdioBackendOptions = {
  readonly command: string;
  readonly args?: readonly string[] | undefined;
  readonly cwd?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly shellInfo?: ShellInfo | undefined;
};

export type JsonlStdioBackendHandle = {
  readonly backend: ControlledTauriBackend;
  readonly getTrace: () => readonly JsonlInvokeTraceEntry[];
  readonly getStderrLines: () => readonly string[];
  readonly close: () => Promise<void>;
};

/**
 * Reusable JSONL stdio ControlledTauriBackend adapter.
 * Sends `{ id, cmd, body }` lines to stdin and resolves/rejects from `{ id, ok }` / `{ id, error }`
 * lines on stdout, allowing manager integration tests to connect a real daemon adapter directly
 * to the mounted production desktop entry.
 */
export function createJsonlStdioBackend(
  options: JsonlStdioBackendOptions,
): JsonlStdioBackendHandle {
  const shellInfo: ShellInfo = options.shellInfo ?? {
    protocolVersion: 1,
    os: "windows",
    arch: "x86_64",
  };
  const child: ChildProcessWithoutNullStreams = spawn(options.command, [...(options.args ?? [])], {
    cwd: options.cwd,
    env: options.env,
    stdio: ["pipe", "pipe", "pipe"],
    shell: false,
    windowsHide: true,
  });

  const pending = new Map<number, Deferred<unknown>>();
  const trace: JsonlInvokeTraceEntry[] = [];
  const stderrLines: string[] = [];
  let nextId = 0;
  let closed = false;

  const failAllPending = (reason: string) => {
    for (const [id, deferred] of pending.entries()) {
      pending.delete(id);
      deferred.reject(reason);
    }
  };

  createInterface({ input: child.stderr }).on("line", (line) => {
    const trimmed = line.trim();
    if (trimmed.length > 0) stderrLines.push(trimmed);
  });

  createInterface({ input: child.stdout }).on("line", (line) => {
    const trimmed = line.trim();
    if (trimmed.length === 0) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      // reason: ignore non-JSON diagnostic lines emitted on stdout by external adapters.
      return;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
    const rawId = Reflect.get(parsed, "id");
    if (typeof rawId !== "number") return;
    const deferred = pending.get(rawId);
    if (!deferred) return;
    pending.delete(rawId);
    if (Object.hasOwn(parsed, "error") && Reflect.get(parsed, "error") !== undefined) {
      const err = Reflect.get(parsed, "error");
      trace.push({ id: rawId, cmd: "", body: {}, phase: "error" });
      deferred.reject(typeof err === "string" ? err : "unavailable");
      return;
    }
    trace.push({ id: rawId, cmd: "", body: {}, phase: "ok" });
    deferred.resolve(Reflect.get(parsed, "ok"));
  });

  const exited = new Promise<void>((resolve) => {
    child.once("close", () => resolve());
  });
  child.on("close", () => {
    closed = true;
    failAllPending("unavailable");
  });

  child.on("error", () => {
    closed = true;
    failAllPending("unavailable");
  });

  const backend: ControlledTauriBackend = {
    shellInfo,
    invoke(cmd, body) {
      if (closed || !child.stdin.writable) {
        return Promise.reject("unavailable");
      }
      nextId += 1;
      const id = nextId;
      const deferred = createDeferred<unknown>();
      pending.set(id, deferred);
      trace.push({ id, cmd, body, phase: "sent" });
      child.stdin.write(`${JSON.stringify({ id, cmd, body })}\n`);
      return deferred.promise;
    },
  };

  return {
    backend,
    getTrace: () => [...trace],
    getStderrLines: () => [...stderrLines],
    async close() {
      closed = true;
      failAllPending("interrupted");
      child.stdin.end();
      // The native adapter writes its final delivery report after stdin closes.
      const deadline = AbortSignal.timeout(10_000);
      const terminate = () => child.kill();
      deadline.addEventListener("abort", terminate, { once: true });
      try {
        await exited;
      } finally {
        deadline.removeEventListener("abort", terminate);
      }
    },
  };
}
