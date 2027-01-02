import type {
  AttachmentId,
  CommandFrame,
  SendMode,
  ServerId,
  SessionError,
  SessionScope,
  TurnRef,
} from "../../../bindings/bindings";
import type { AgentHostClient, HostResult } from "../session-contract";
import { decodeCommandFrame, decodeEventFrame } from "../session-frames";
import { toSessionKey } from "../session-identity";
import { collectUsedTurnIdentities, type TurnIdentityAllocator } from "./live-id-allocator";
import type { LiveChatAction } from "./live-session-actions";
import { formatSessionError } from "./live-session-errors";
import {
  canMutateLiveSession,
  isSupersededScope,
  selectLiveSessionState,
  validateLiveSubmit,
} from "./live-session-reducer";
import type {
  ConnectSessionOptions,
  LiveChatStoreState,
  SessionSnapshotSource,
} from "./live-session-types";
import { validateSessionSnapshot } from "./live-snapshot-folding";

export type TransportLoopContext = {
  readonly hostClient: AgentHostClient;
  readonly snapshotSource?: SessionSnapshotSource | undefined;
  readonly idAllocator: TurnIdentityAllocator;
  readonly getStore: () => LiveChatStoreState;
  readonly isDisposed: () => boolean;
  readonly dispatch: (action: LiveChatAction) => void;
  readonly loopRunning: Set<string>;
};

export function sendValidatedCommand(
  hostClient: AgentHostClient,
  scope: SessionScope,
  command: CommandFrame["command"],
): Promise<HostResult<void>> {
  return hostClient.submit(decodeCommandFrame({ protocolVersion: 1, scope, command }));
}

export function buildConnectCommand(
  after: number,
  canResume: boolean,
  model: Extract<CommandFrame["command"], { kind: "start" }>["model"],
  mcpServers: readonly ServerId[] | undefined,
  established = false,
): CommandFrame["command"] {
  if ((after > 0 || established) && canResume) return { kind: "resume", after };
  return { kind: "start", model, mcpServers: [...(mcpServers ?? [])] };
}

export function canResyncSource(source?: SessionSnapshotSource): boolean {
  return source !== undefined && source.supportsResync !== false;
}

export async function submitValidatedTurn(
  ctx: TransportLoopContext,
  scope: SessionScope,
  mode: Exclude<SendMode, "queue">,
  text: string,
  attachments: readonly AttachmentId[],
  clearDraft: boolean,
  onSubmitted: (scope: SessionScope) => void,
): Promise<boolean> {
  if (ctx.isDisposed() || !canMutateLiveSession(ctx.getStore(), scope).ok) return false;
  const state = selectLiveSessionState(ctx.getStore(), scope);
  const check = validateLiveSubmit(state, mode, text, attachments);
  if (!check.ok) {
    ctx.dispatch({ type: "record_unsupported", scope, action: mode, reason: check.reason });
    return false;
  }
  const used = collectUsedTurnIdentities(state);
  const turnId =
    mode === "steer" && state.activeTurn
      ? state.activeTurn.turnId
      : ctx.idAllocator.nextTurnId(used.usedTurnIds);
  const turn: TurnRef = {
    turnId,
    submissionId: ctx.idAllocator.nextSubmissionId(used.usedSubmissionIds),
  };
  ctx.dispatch({ type: "begin_submit", scope, turn, mode, text, attachments, clearDraft });
  const res = await sendValidatedCommand(ctx.hostClient, scope, {
    kind: "submit",
    turn,
    mode,
    text,
    attachments: [...attachments],
  });
  if (ctx.isDisposed() || isSupersededScope(ctx.getStore(), scope)) return false;
  if (!res.ok) {
    ctx.dispatch({ type: "submit_failed", scope, turn, mode, text, attachments, error: res.error });
    return false;
  }
  onSubmitted(scope);
  return true;
}

export function dispatchDisconnected(
  ctx: TransportLoopContext,
  scope: SessionScope,
  error: SessionError,
): void {
  ctx.dispatch({ type: "set_connection_status", scope, status: "disconnected", error });
}

export async function loadValidatedSnapshot(
  ctx: TransportLoopContext,
  scope: SessionScope,
  signal: AbortSignal,
  purpose: "connect" | "resync",
  options?: ConnectSessionOptions,
): Promise<boolean> {
  if (!ctx.snapshotSource) return purpose === "connect";
  const loaded = await ctx.snapshotSource.load(scope, signal);
  if (signal.aborted || ctx.isDisposed() || isSupersededScope(ctx.getStore(), scope)) return false;
  if (!loaded.ok) {
    dispatchDisconnected(ctx, scope, loaded.error);
    return false;
  }
  // A first connection may have no history. A sequence gap needs a snapshot.
  if (loaded.value === null) return purpose === "connect";
  try {
    const { snapshot, rejectedCount } = validateSessionSnapshot(loaded.value, scope);
    ctx.dispatch({ type: "apply_snapshot", scope, snapshot, modelOptions: options?.modelOptions });
    for (let i = 0; i < rejectedCount; i += 1) {
      ctx.dispatch({
        type: "record_rejected_event",
        scope,
        reason: "Rejected malformed snapshot record.",
      });
    }
    return true;
  } catch (err) {
    ctx.dispatch({
      type: "record_rejected_event",
      scope,
      reason: err instanceof Error ? err.message : "Rejected malformed snapshot.",
    });
    dispatchDisconnected(ctx, scope, "stale");
    return false;
  }
}

export async function dispatchNextQueuedItem(
  ctx: TransportLoopContext,
  scope: SessionScope,
): Promise<void> {
  if (ctx.isDisposed() || !canMutateLiveSession(ctx.getStore(), scope).ok) return;
  const state = selectLiveSessionState(ctx.getStore(), scope);
  if (state.queuePaused || !state.capabilities.queue) return;
  if (
    state.queuedFollowUps.some((item) => item.status === "submitting" || item.status === "queued")
  ) {
    return;
  }
  const nextItem = state.queuedFollowUps.find(
    (item) => item.status === "waiting" && item.turn === null,
  );
  if (!nextItem) return;
  const used = collectUsedTurnIdentities(state);
  const turn: TurnRef = {
    turnId: ctx.idAllocator.nextTurnId(used.usedTurnIds),
    submissionId: ctx.idAllocator.nextSubmissionId(used.usedSubmissionIds),
  };
  ctx.dispatch({ type: "mark_queue_item_submitting", scope, id: nextItem.id, turn });
  const res = await sendValidatedCommand(ctx.hostClient, scope, {
    kind: "submit",
    turn,
    mode: "queue",
    text: nextItem.text,
    attachments: [...nextItem.attachments],
  });
  if (ctx.isDisposed() || isSupersededScope(ctx.getStore(), scope)) return;
  if (!res.ok) {
    ctx.dispatch({
      type: "queue_item_submit_failed",
      scope,
      id: nextItem.id,
      turn,
      error: res.error,
    });
  }
}

export async function runSessionEventLoop(
  ctx: TransportLoopContext,
  scope: SessionScope,
  signal: AbortSignal,
): Promise<void> {
  const key = toSessionKey(scope);
  if (ctx.loopRunning.has(key)) return;
  ctx.loopRunning.add(key);
  try {
    while (!signal.aborted && !ctx.isDisposed()) {
      const after = selectLiveSessionState(ctx.getStore(), scope).lastEventSequence;
      const result = await ctx.hostClient.next(scope, after, signal);
      if (signal.aborted || ctx.isDisposed() || isSupersededScope(ctx.getStore(), scope)) break;
      if (!result.ok) {
        if (result.error === "stale") {
          ctx.dispatch({
            type: "mark_stale",
            scope,
            reason: formatSessionError("stale"),
            canResync: canResyncSource(ctx.snapshotSource),
          });
        } else {
          ctx.dispatch({
            type: "disconnect_session",
            scope,
            reason: formatSessionError(result.error),
          });
        }
        break;
      }
      try {
        ctx.dispatch({ type: "apply_event_frame", scope, frame: decodeEventFrame(result.value) });
      } catch {
        ctx.dispatch({
          type: "record_rejected_event",
          scope,
          reason: "Rejected malformed event frame.",
        });
        continue;
      }
      const updated = selectLiveSessionState(ctx.getStore(), scope);
      if (updated.resyncRequired) {
        const reason =
          updated.notice.kind === "stale" ? updated.notice.reason : formatSessionError("stale");
        ctx.dispatch({
          type: "mark_stale",
          scope,
          reason,
          canResync: canResyncSource(ctx.snapshotSource),
        });
        break;
      }
      if (updated.activeTurn === null && !updated.queuePaused) {
        void dispatchNextQueuedItem(ctx, scope);
      }
    }
  } finally {
    ctx.loopRunning.delete(key);
  }
}
