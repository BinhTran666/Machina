import { invoke as tauriInvoke, isTauri } from "@tauri-apps/api/core";
import type {
  CatalogQuery,
  CatalogReply,
  CommandFrame,
  EventFrame,
  HostSessionSnapshot,
  RequestId,
  SessionScope,
} from "../../../bindings/bindings";
import {
  decodeCatalogQuery,
  decodeCatalogReply,
  decodeSessionScope,
  id,
  uint,
} from "../session-codec";
import type { AgentHostClient, HostResult } from "../session-contract";
import {
  decodeCommandFrame,
  decodeEventFrame,
  decodeHostSessionSnapshot,
  isNextLiveEvent,
} from "../session-frames";
import { isSameSession } from "../session-identity";
import { isCatalogQueryEqual, mapInvokeError } from "./error-mapping";

export type HostCommandName =
  | "agent_host_discover"
  | "agent_host_submit"
  | "agent_host_next"
  | "agent_host_cancel_next"
  | "agent_host_snapshot";

export type HostInvokeFn = (
  command: HostCommandName,
  args: Readonly<Record<string, unknown>>,
) => Promise<unknown>;

export type TauriHostClientOptions = {
  readonly invoke?: HostInvokeFn | undefined;
  readonly isAvailable?: (() => boolean) | undefined;
  readonly nextRequestId?: (() => string) | undefined;
};

const MAX_AFTER_SEQUENCE = 0xffff_fffe;

function defaultInvoke(
  command: HostCommandName,
  args: Readonly<Record<string, unknown>>,
): Promise<unknown> {
  return tauriInvoke<unknown>(command, args);
}

function defaultIsAvailable(): boolean {
  return isTauri();
}

function createRequestIdGenerator(): () => string {
  // The native cancellation registry survives webview reloads.
  const instance = globalThis.crypto.randomUUID();
  let counter = 0;
  return () => {
    counter += 1;
    return `next-${instance}-${counter}`;
  };
}

function decodeOutbound<T>(decode: () => T): HostResult<T> {
  try {
    return { ok: true, value: decode() };
  } catch {
    return { ok: false, error: "invalid" };
  }
}

function decodeInbound<T>(decode: () => T): HostResult<T> {
  try {
    return { ok: true, value: decode() };
  } catch {
    return { ok: false, error: "invalid" };
  }
}

export function createTauriHostClient(options: TauriHostClientOptions = {}): AgentHostClient {
  const invoke = options.invoke ?? defaultInvoke;
  const isAvailable = options.isAvailable ?? defaultIsAvailable;
  const nextRequestId = options.nextRequestId ?? createRequestIdGenerator();

  return {
    async discover(query: CatalogQuery): Promise<HostResult<CatalogReply>> {
      if (!isAvailable()) return { ok: false, error: "unavailable" };

      const validated = decodeOutbound(() => decodeCatalogQuery(query));
      if (!validated.ok) return validated;

      let raw: unknown;
      try {
        raw = await invoke("agent_host_discover", { query: validated.value });
      } catch (err) {
        return { ok: false, error: mapInvokeError(err) };
      }

      const decoded = decodeInbound(() => decodeCatalogReply(raw));
      if (!decoded.ok) return decoded;
      if (!isCatalogQueryEqual(decoded.value.query, validated.value)) {
        return { ok: false, error: "stale" };
      }
      return decoded;
    },

    async submit(frame: CommandFrame): Promise<HostResult<void>> {
      if (!isAvailable()) return { ok: false, error: "unavailable" };

      const validated = decodeOutbound(() => decodeCommandFrame(frame));
      if (!validated.ok) return validated;

      try {
        await invoke("agent_host_submit", { frame: validated.value });
        return { ok: true, value: undefined };
      } catch (err) {
        return { ok: false, error: mapInvokeError(err) };
      }
    },

    async next(
      scope: SessionScope,
      after: number,
      signal: AbortSignal,
    ): Promise<HostResult<EventFrame>> {
      if (!isAvailable()) return { ok: false, error: "unavailable" };

      const validated = decodeOutbound(() => {
        const checkedScope = decodeSessionScope(scope);
        const checkedAfter = uint(after);
        if (checkedAfter > MAX_AFTER_SEQUENCE) {
          throw new TypeError("Invalid agent session cursor");
        }
        return { scope: checkedScope, after: checkedAfter };
      });
      if (!validated.ok) return validated;

      if (signal.aborted) return { ok: false, error: "interrupted" };

      const validatedId = decodeOutbound(() => id<RequestId>(nextRequestId()));
      if (!validatedId.ok) return validatedId;

      const requestId = validatedId.value;
      let cancelFired = false;
      const sendCancel = () => {
        if (cancelFired) return;
        cancelFired = true;
        void invoke("agent_host_cancel_next", { requestId }).catch(() => {
          // reason: cancellation is best effort after the caller has already aborted.
        });
      };

      let onAbort: (() => void) | undefined;
      const abortPromise = new Promise<HostResult<EventFrame>>((resolve) => {
        onAbort = () => {
          sendCancel();
          resolve({ ok: false, error: "interrupted" });
        };
        signal.addEventListener("abort", onAbort, { once: true });
      });

      const responsePromise: Promise<HostResult<EventFrame>> = invoke("agent_host_next", {
        scope: validated.value.scope,
        after: validated.value.after,
        requestId,
      }).then(
        (raw) => {
          const decoded = decodeInbound(() => decodeEventFrame(raw));
          if (!decoded.ok) return decoded;
          if (!isNextLiveEvent(decoded.value, validated.value.scope, validated.value.after)) {
            return { ok: false, error: "stale" };
          }
          return decoded;
        },
        (err: unknown) => ({ ok: false, error: mapInvokeError(err) }),
      );

      try {
        return await Promise.race([responsePromise, abortPromise]);
      } finally {
        if (onAbort !== undefined) {
          signal.removeEventListener("abort", onAbort);
        }
      }
    },

    async snapshot(scope: SessionScope): Promise<HostResult<HostSessionSnapshot>> {
      if (!isAvailable()) return { ok: false, error: "unavailable" };

      const validated = decodeOutbound(() => decodeSessionScope(scope));
      if (!validated.ok) return validated;

      let raw: unknown;
      try {
        raw = await invoke("agent_host_snapshot", { scope: validated.value });
      } catch (err) {
        return { ok: false, error: mapInvokeError(err) };
      }

      const decoded = decodeInbound(() => decodeHostSessionSnapshot(raw));
      if (!decoded.ok) return decoded;
      if (!isSameSession(decoded.value.scope, validated.value)) {
        return { ok: false, error: "stale" };
      }
      return decoded;
    },
  };
}
