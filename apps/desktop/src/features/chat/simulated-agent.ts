import type { AgentEvent, ChatAction } from "./conversation-types";
import { toSessionKey } from "./session-identity";
import type { ChatSessionRef } from "./session-identity";
import {
  createLateChunkEvent,
  KNOWN_FAILURE_REASON,
  planSimulatedTurn,
  type SimulatedTurnScript,
  UNCERTAIN_DELIVERY_REASON,
} from "./simulated-scenarios";

export { createLateChunkEvent, planSimulatedTurn, type SimulatedTurnScript };

export type SimulatedPlaybackMode = "paced" | "stepped";

type AfterAllowEntry = { readonly turnId: string; readonly steps: readonly AgentEvent[] };

export function createSimulatedAgentDriver(options: {
  readonly dispatch: (action: ChatAction) => void;
  readonly stepDelayMs?: number | undefined;
  readonly onQueueChange?: (() => void) | undefined;
}) {
  const stepDelayMs = options.stepDelayMs ?? 120;
  let playbackMode: SimulatedPlaybackMode = "paced";
  let disposed = false;
  const queues = new Map<string, AgentEvent[]>();
  const afterAllow = new Map<string, AfterAllowEntry>();
  const timers = new Map<string, ReturnType<typeof globalThis.setTimeout>>();

  const clearTimer = (key: string) => {
    const timer = timers.get(key);
    if (timer !== undefined) {
      globalThis.clearTimeout(timer);
      timers.delete(key);
    }
  };
  const clearAllTimers = () => {
    for (const timer of timers.values()) globalThis.clearTimeout(timer);
    timers.clear();
  };
  const scheduleNext = (session: ChatSessionRef) => {
    if (disposed || playbackMode !== "paced") return;
    const key = toSessionKey(session);
    if (timers.has(key) || (queues.get(key)?.length ?? 0) === 0) return;
    const timer = globalThis.setTimeout(() => {
      timers.delete(key);
      stepNext(session);
    }, stepDelayMs);
    timers.set(key, timer);
  };
  const stepNext = (session: ChatSessionRef): boolean => {
    if (disposed) return false;
    const key = toSessionKey(session);
    clearTimer(key);
    const queue = queues.get(key);
    const event = queue?.shift();
    if (!event) {
      queues.delete(key);
      return false;
    }
    if (queue && queue.length === 0) queues.delete(key);
    options.dispatch({ type: "apply_agent_event", event });
    options.onQueueChange?.();
    if (playbackMode === "paced" && event.type !== "permission_requested") scheduleNext(session);
    return true;
  };
  const cancel = (session: ChatSessionRef) => {
    const key = toSessionKey(session);
    clearTimer(key);
    queues.delete(key);
    afterAllow.delete(key);
    options.onQueueChange?.();
  };

  return {
    setPlaybackMode(mode: SimulatedPlaybackMode) {
      playbackMode = mode;
      if (mode === "stepped") {
        clearAllTimers();
        return;
      }
      for (const queue of queues.values()) {
        if (queue[0]) scheduleNext(queue[0].session);
      }
    },
    getPendingCount(session: ChatSessionRef): number {
      return queues.get(toSessionKey(session))?.length ?? 0;
    },
    startTurn(script: SimulatedTurnScript) {
      if (disposed) return;
      const key = toSessionKey(script.session);
      clearTimer(key);
      queues.delete(key);
      afterAllow.delete(key);
      if (script.preSendOutcome === "known_failure") {
        options.dispatch({
          type: "apply_agent_event",
          event: {
            type: "send_failed_known",
            session: script.session,
            turnId: script.turnId,
            reason: script.failureReason ?? KNOWN_FAILURE_REASON,
          },
        });
        options.onQueueChange?.();
        return;
      }
      if (script.preSendOutcome === "uncertain_delivery") {
        options.dispatch({
          type: "apply_agent_event",
          event: {
            type: "send_outcome_uncertain",
            session: script.session,
            turnId: script.turnId,
            reason: script.failureReason ?? UNCERTAIN_DELIVERY_REASON,
          },
        });
        options.onQueueChange?.();
        return;
      }
      options.dispatch({
        type: "apply_agent_event",
        event: {
          type: "send_accepted",
          session: script.session,
          turnId: script.turnId,
          timestamp: new Date().toISOString(),
        },
      });
      const initialQueue: AgentEvent[] = [
        ...script.beforePermissionSteps,
        ...(script.permissionStep ? [script.permissionStep] : []),
      ];
      if (initialQueue.length > 0) queues.set(key, initialQueue);
      if (script.afterAllowSteps.length > 0) {
        afterAllow.set(key, { turnId: script.turnId, steps: script.afterAllowSteps });
      }
      options.onQueueChange?.();
      scheduleNext(script.session);
    },
    resumeAfterAllow(session: ChatSessionRef, turnId: string) {
      if (disposed) return;
      const key = toSessionKey(session);
      const pending = afterAllow.get(key);
      if (!pending || pending.turnId !== turnId) return;
      afterAllow.delete(key);
      queues.set(key, [...(queues.get(key) ?? []), ...pending.steps]);
      options.onQueueChange?.();
      scheduleNext(session);
    },
    stepNext,
    completeImmediately(session: ChatSessionRef) {
      if (disposed) return;
      const key = toSessionKey(session);
      clearTimer(key);
      const queue = queues.get(key);
      if (!queue) return;
      while (queue.length > 0) {
        const event = queue.shift();
        if (!event) break;
        options.dispatch({ type: "apply_agent_event", event });
        if (event.type === "permission_requested") break;
      }
      if (queue.length === 0) queues.delete(key);
      options.onQueueChange?.();
    },
    cancel,
    dispose() {
      disposed = true;
      clearAllTimers();
      queues.clear();
      afterAllow.clear();
    },
  };
}
