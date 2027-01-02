import type { SessionScope } from "../../../bindings/bindings";
import { decodeHostSessionSnapshot } from "../session-frames";
import { isSameSession } from "../session-identity";
import { isSupersededScope, selectLiveSessionState } from "./live-session-queue";
import type { ConnectSessionOptions } from "./live-session-types";
import {
  buildConnectCommand,
  dispatchDisconnected,
  loadValidatedSnapshot,
  runSessionEventLoop,
  sendValidatedCommand,
  type TransportLoopContext,
} from "./live-transport-loop";

function isStopped(ctx: TransportLoopContext, scope: SessionScope, signal: AbortSignal): boolean {
  return signal.aborted || ctx.isDisposed() || isSupersededScope(ctx.getStore(), scope);
}

/**
 * Fetches authoritative read-only daemon state after live Resume or resync.
 * Leaves activeTurn untouched if the host does not support snapshots.
 */
export async function syncHostSnapshot(
  ctx: TransportLoopContext,
  scope: SessionScope,
  signal: AbortSignal,
): Promise<boolean> {
  if (!ctx.hostClient.snapshot) return true;
  const snapRes = await ctx.hostClient.snapshot(scope);
  if (isStopped(ctx, scope, signal)) return false;
  if (!snapRes.ok) {
    if (snapRes.error === "unsupported") return true;
    if (snapRes.error === "invalid") {
      ctx.dispatch({
        type: "record_rejected_event",
        scope,
        reason: "Rejected malformed host snapshot.",
      });
    }
    dispatchDisconnected(ctx, scope, snapRes.error);
    return false;
  }
  let decoded;
  try {
    decoded = decodeHostSessionSnapshot(snapRes.value);
  } catch (err) {
    ctx.dispatch({
      type: "record_rejected_event",
      scope,
      reason: err instanceof Error ? err.message : "Rejected malformed host snapshot.",
    });
    dispatchDisconnected(ctx, scope, "invalid");
    return false;
  }
  if (!isSameSession(decoded.scope, scope)) {
    ctx.dispatch({
      type: "record_rejected_event",
      scope,
      reason: "Host snapshot scope did not match requested session.",
    });
    dispatchDisconnected(ctx, scope, "stale");
    return false;
  }
  ctx.dispatch({ type: "apply_host_snapshot", scope, snapshot: decoded });
  return true;
}

export async function connectAndStartLoop(
  ctx: TransportLoopContext,
  scope: SessionScope,
  reconnecting: boolean,
  opts: ConnectSessionOptions | undefined,
  signal: AbortSignal,
): Promise<void> {
  ctx.dispatch({
    type: "ensure_session",
    scope,
    connectionStatus: reconnecting ? "reconnecting" : "connecting",
    capabilities: opts?.capabilities,
    model: opts?.model,
    modelOptions: opts?.modelOptions,
  });
  if (!(await loadValidatedSnapshot(ctx, scope, signal, "connect", opts))) return;
  if (isStopped(ctx, scope, signal)) return;
  const state = selectLiveSessionState(ctx.getStore(), scope);
  const after = Math.max(opts?.resumeAfter ?? 0, state.lastEventSequence, state.resumeCursor);
  const cmd = buildConnectCommand(
    after,
    state.capabilities.resume,
    state.model,
    opts?.mcpServers,
    state.sessionEstablished,
  );
  const res = await sendValidatedCommand(ctx.hostClient, scope, cmd);
  if (isStopped(ctx, scope, signal)) return;
  if (!res.ok) {
    dispatchDisconnected(ctx, scope, res.error);
    return;
  }
  if (cmd.kind === "resume") {
    if (!(await syncHostSnapshot(ctx, scope, signal))) return;
    if (isStopped(ctx, scope, signal)) return;
    ctx.dispatch({ type: "set_connection_status", scope, status: "ready", error: null });
  } else {
    ctx.dispatch({
      type: "set_connection_status",
      scope,
      status: reconnecting ? "reconnecting" : "connecting",
      established: true,
    });
  }
  void runSessionEventLoop(ctx, scope, signal);
}
