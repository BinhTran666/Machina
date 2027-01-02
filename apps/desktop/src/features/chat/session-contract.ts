import { isSameSession } from "./session-identity";
import type {
  CatalogQuery,
  CatalogReply,
  CatalogEntry,
  CommandFrame,
  EventFrame,
  HostSessionSnapshot,
  SessionScope,
  SessionCommand,
  SessionError,
  Capabilities,
  ModelSelection,
  TurnRef,
  TurnUpdate,
} from "../../bindings/bindings";

/** A host command receipt is not evidence of provider delivery. */
export type HostResult<T> = { ok: true; value: T } | { ok: false; error: SessionError };

export type AgentHostClient = {
  discover(query: CatalogQuery): Promise<HostResult<CatalogReply>>;
  submit(frame: CommandFrame): Promise<HostResult<void>>;
  next(scope: SessionScope, after: number, signal: AbortSignal): Promise<HostResult<EventFrame>>;
  snapshot?(scope: SessionScope): Promise<HostResult<HostSessionSnapshot>>;
};

export type AgentSelection = {
  readonly query: CatalogQuery;
  readonly entry: CatalogEntry;
  readonly model: ModelSelection | null;
};

/** Provide correlation with each action so an old callback cannot target the active tab. */
export type ChatReply = {
  readonly scope: SessionScope;
  readonly command: Extract<SessionCommand, { kind: "permission" | "input" }>;
};

export type LiveTurn = {
  readonly turn: TurnRef;
  readonly prompt: string;
  readonly updates: readonly TurnUpdate[];
};

export type ChatView = {
  readonly scope: SessionScope;
  readonly capabilities: Capabilities;
  readonly model: ModelSelection | null;
  readonly turns: readonly LiveTurn[];
  readonly draft: string;
  readonly pending: {
    readonly turn: TurnRef;
    readonly request: Extract<TurnUpdate, { kind: "permissionRequested" | "inputRequested" }>;
  } | null;
  readonly error: SessionError | null;
  readonly onReply: (reply: ChatReply) => void;
};

/** Match the original question before forwarding a UI answer. The host revalidates it. */
export function matchesPendingReply(view: ChatView, reply: ChatReply): boolean {
  const { pending } = view;
  const { command } = reply;
  if (!pending || view.error !== null || !isSameSession(view.scope, reply.scope)) return false;
  return (
    pending.turn.turnId === command.turn.turnId &&
    pending.turn.submissionId === command.turn.submissionId &&
    pending.request.requestId === command.requestId &&
    (command.kind === "input"
      ? view.capabilities.input && pending.request.kind === "inputRequested"
      : view.capabilities.permissions && pending.request.kind === "permissionRequested")
  );
}
