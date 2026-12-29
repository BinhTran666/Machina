import type { SessionScope } from "../../bindings/bindings";

/** The two-field form is confined to the existing simulator. Live IPC requires a full scope. */
type DemoSession = {
  readonly worktreeId: string;
  readonly sessionId: string;
  readonly host?: never;
  readonly providerId?: never;
  readonly profileId?: never;
  readonly attemptId?: never;
};

export type ChatSessionRef = DemoSession | Readonly<SessionScope>;

export type SessionKey = string & { readonly __brand: "ChatSessionKey" };

function conversationParts(ref: SessionScope) {
  const host = ref.host;
  return [
    host.kind,
    host.kind === "wsl" ? host.distro : null,
    ref.worktreeId,
    ref.providerId,
    ref.profileId,
    ref.sessionId,
  ];
}

/** Durable identity for history and drafts. Never use this to route a decision. */
export function toConversationKey(ref: SessionScope): string {
  return JSON.stringify(conversationParts(ref));
}

/** Delivery, pending controls and live updates must also match the attempt. */
export function toSessionKey(ref: ChatSessionRef): SessionKey {
  const tuple =
    ref.host === undefined
      ? [ref.worktreeId, ref.sessionId]
      : [...conversationParts(ref), ref.attemptId];
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- branded tuple encoding is constructed solely here
  return JSON.stringify(tuple) as SessionKey;
}

export function isSameSession(a: ChatSessionRef, b: ChatSessionRef): boolean {
  return toSessionKey(a) === toSessionKey(b);
}

export function formatSessionBadge(ref: ChatSessionRef): string {
  return `${ref.worktreeId} / ${ref.sessionId}`;
}
