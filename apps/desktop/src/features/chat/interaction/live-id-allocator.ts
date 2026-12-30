import type { SubmissionId, TurnId } from "../../../bindings/bindings";
import { id } from "../session-codec";
import type { LiveSessionState } from "./live-session-types";

export type TurnIdentityAllocator = {
  readonly nextTurnId: (used: ReadonlySet<string>) => TurnId;
  readonly nextSubmissionId: (used: ReadonlySet<string>) => SubmissionId;
  readonly nextQueueId: (used: ReadonlySet<string>) => string;
};

export type UsedTurnIdentities = {
  readonly usedTurnIds: Set<string>;
  readonly usedSubmissionIds: Set<string>;
  readonly usedQueueIds: Set<string>;
};

function generateInstanceToken(): string {
  const randomUuid = globalThis.crypto?.randomUUID?.();
  if (randomUuid) return randomUuid.replaceAll("-", "");
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function allocateUnique<T extends string>(
  prefix: string,
  used: ReadonlySet<string>,
  counter: { value: number },
  validate: (value: string) => T,
): T {
  let candidate = `${prefix}-${counter.value}`;
  counter.value += 1;
  while (used.has(candidate)) {
    candidate = `${prefix}-${counter.value}`;
    counter.value += 1;
  }
  return validate(candidate);
}

/**
 * Restart-safe identity allocator using a fresh instance token per controller
 * lifetime so new turns never collide across reloads or partial snapshots.
 */
export function createRestartSafeIdentityAllocator(options?: {
  readonly instanceToken?: string | undefined;
}): TurnIdentityAllocator {
  const rawToken = options?.instanceToken ?? generateInstanceToken();
  const safeToken = rawToken.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 48) || "inst";
  const turnCounter = { value: 1 };
  const submissionCounter = { value: 1 };
  const queueCounter = { value: 1 };
  return {
    nextTurnId: (used) => allocateUnique(`t-${safeToken}`, used, turnCounter, id<TurnId>),
    nextSubmissionId: (used) =>
      allocateUnique(`s-${safeToken}`, used, submissionCounter, id<SubmissionId>),
    nextQueueId: (used) => allocateUnique(`q-${safeToken}`, used, queueCounter, (v) => v),
  };
}

/**
 * Deterministic allocator for tests; still skips any ID already present in the
 * snapshot or current session state.
 */
export function createDeterministicIdentityAllocator(prefix = "det"): TurnIdentityAllocator {
  return createRestartSafeIdentityAllocator({ instanceToken: prefix });
}

export function collectUsedTurnIdentities(state: LiveSessionState): UsedTurnIdentities {
  const usedTurnIds = new Set<string>(state.seenTurnIds);
  const usedSubmissionIds = new Set<string>(state.seenSubmissionIds);
  const usedQueueIds = new Set<string>();
  for (const turn of state.turns) {
    usedTurnIds.add(turn.turn.turnId);
    usedSubmissionIds.add(turn.turn.submissionId);
    usedSubmissionIds.add(turn.latestSubmissionId);
  }
  if (state.activeTurn) {
    usedTurnIds.add(state.activeTurn.turnId);
    usedSubmissionIds.add(state.activeTurn.submissionId);
  }
  for (const item of state.queuedFollowUps) {
    usedQueueIds.add(item.id);
    if (item.turn) {
      usedTurnIds.add(item.turn.turnId);
      usedSubmissionIds.add(item.turn.submissionId);
    }
  }
  return { usedTurnIds, usedSubmissionIds, usedQueueIds };
}
