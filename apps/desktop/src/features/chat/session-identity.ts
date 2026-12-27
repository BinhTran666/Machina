/** Opaque, case-sensitive pair identifying a conversation within a worktree. */
export type ChatSessionRef = {
  readonly worktreeId: string;
  readonly sessionId: string;
};

/** Collision-free branded key derived from a (worktreeId, sessionId) pair. */
export type SessionKey = string & { readonly __brand: "ChatSessionKey" };

/**
 * Encodes a worktree/session pair as a canonical JSON tuple so case differences
 * ("Oak" vs "oak") and delimiter characters ("/" or ":") can never collide.
 */
export function toSessionKey(ref: ChatSessionRef): SessionKey {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- branded tuple encoding is constructed solely here
  return JSON.stringify([ref.worktreeId, ref.sessionId]) as SessionKey;
}

export function isSameSession(a: ChatSessionRef, b: ChatSessionRef): boolean {
  return a.worktreeId === b.worktreeId && a.sessionId === b.sessionId;
}

export function formatSessionBadge(ref: ChatSessionRef): string {
  return `${ref.worktreeId} / ${ref.sessionId}`;
}
