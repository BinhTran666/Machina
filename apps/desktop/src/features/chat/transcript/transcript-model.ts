import type {
  AttachmentId,
  Delivery,
  ExecutionHost,
  PermissionDecision,
  RequestId,
  SessionError,
  StopReason,
  ToolCallId,
  ToolStatus,
  TurnRef,
} from "../../../bindings/bindings";
import type { ChatView } from "../session-contract";
import type { SessionKey } from "../session-identity";
import type { DiffFileSummary, ParsedDiff } from "./diff-patch";

export type TranscriptAttachment = {
  readonly id: AttachmentId;
  readonly label: string;
  readonly kind?: "file" | "image" | "text" | "unknown" | undefined;
  readonly sizeLabel?: string | undefined;
};

export type ProjectedToolCall = {
  readonly toolCallId: ToolCallId;
  readonly title: string;
  readonly status: ToolStatus;
  readonly output: string;
  readonly diffs: readonly ParsedDiff[];
};

export type ProjectedChildTask = {
  readonly taskId: ToolCallId;
  readonly title: string;
  readonly status: ToolStatus;
};

export type ProjectedReceiptStatus = PermissionDecision | "resolved" | "expired";

export type ProjectedReceipt =
  | {
      readonly kind: "permission";
      readonly requestId: RequestId;
      readonly toolCallId: ToolCallId;
      readonly action: string;
      readonly target: string;
      readonly status: ProjectedReceiptStatus;
    }
  | {
      readonly kind: "input";
      readonly requestId: RequestId;
      readonly prompt: string;
      readonly status: ProjectedReceiptStatus;
    };

export type ProjectedTurnItem =
  | { readonly kind: "text"; readonly id: string; readonly text: string }
  | { readonly kind: "tool"; readonly id: string; readonly tool: ProjectedToolCall }
  | { readonly kind: "diff"; readonly id: string; readonly diff: ParsedDiff }
  | { readonly kind: "plan"; readonly id: string; readonly steps: readonly string[] }
  | {
      readonly kind: "childWork";
      readonly id: string;
      readonly tasks: readonly ProjectedChildTask[];
    }
  | { readonly kind: "unknown"; readonly id: string; readonly rawKind: string };

export type ProjectedTurnStatus = "streaming" | "waiting" | "completed" | "cancelled" | "failed";

export type ProjectedTurn = {
  readonly turnKey: string;
  readonly turn: TurnRef;
  readonly prompt: string;
  readonly attachments: readonly TranscriptAttachment[];
  readonly delivery: Delivery | null;
  readonly items: readonly ProjectedTurnItem[];
  readonly diffSummary: DiffFileSummary | null;
  readonly context: { readonly used: number; readonly limit: number } | null;
  readonly receipts: readonly ProjectedReceipt[];
  readonly stopReason: StopReason | null;
  readonly error: SessionError | null;
  readonly status: ProjectedTurnStatus;
};

export type ProjectedTranscript = {
  readonly sessionKey: SessionKey;
  readonly hostLabel: string;
  readonly turns: readonly ProjectedTurn[];
  readonly pendingActionable: boolean;
  readonly pendingInvalidReason: string | null;
};

export function toTurnKey(turn: TurnRef): string {
  return JSON.stringify([turn.turnId, turn.submissionId]);
}

export function formatHostLabel(host: ExecutionHost): string {
  switch (host.kind) {
    case "windows":
      return "Windows";
    case "macos":
      return "macOS";
    case "linux":
      return "Linux";
    case "wsl":
      return `WSL (${host.distro})`;
  }
}

export function formatSessionErrorMessage(error: SessionError): string {
  switch (error) {
    case "invalid":
      return "The request could not be validated by the host.";
    case "stale":
      return "This session state is stale after a change or reconnect.";
    case "unsupported":
      return "This action is not supported by the active provider.";
    case "unavailable":
      return "The execution host is currently unavailable.";
    case "authenticationRequired":
      return "Authentication is required on the execution host.";
    case "interrupted":
      return "The session was interrupted before completion.";
    case "conflict":
      return "Another active operation conflicts with this request.";
    case "timeout":
      return "The request timed out before receiving a response.";
  }
}

/**
 * Merges tool output updates without duplicating repeated or cumulative snapshots.
 */
export function mergeToolOutput(previous: string, incoming: string): string {
  if (incoming.length === 0) return previous;
  if (previous.length === 0) return incoming;
  if (incoming === previous) return previous;
  if (incoming.startsWith(previous)) return incoming;
  if (previous.endsWith(incoming)) return previous;
  return `${previous}${incoming}`;
}

export function getPendingInvalidReason(view: ChatView): string | null {
  const { pending } = view;
  if (!pending) return null;
  if (view.error !== null) {
    return `Pending request is no longer actionable (${formatSessionErrorMessage(view.error).charAt(0).toLowerCase()}${formatSessionErrorMessage(view.error).slice(1).replace(/\.$/, "")}).`;
  }
  const hasCapability =
    pending.request.kind === "permissionRequested"
      ? view.capabilities.permissions
      : view.capabilities.input;
  if (!hasCapability) {
    return pending.request.kind === "permissionRequested"
      ? "Permission responses are disabled for this session."
      : "Input responses are disabled for this session.";
  }
  const targetKey = toTurnKey(pending.turn);
  const matchingTurn = view.turns.find((candidate) => toTurnKey(candidate.turn) === targetKey);
  if (!matchingTurn) return null;
  for (const update of matchingTurn.updates) {
    if (update.kind === "completed" || update.kind === "failed") {
      return "This turn is no longer active.";
    }
    if (
      pending.request.kind === "permissionRequested" &&
      update.kind === "permissionResolved" &&
      update.requestId === pending.request.requestId
    ) {
      return "This permission request has already been resolved.";
    }
    if (
      pending.request.kind === "inputRequested" &&
      update.kind === "inputResolved" &&
      update.requestId === pending.request.requestId
    ) {
      return "This input request has already been resolved.";
    }
  }
  return null;
}

export function isPendingActionable(view: ChatView): boolean {
  return view.pending !== null && getPendingInvalidReason(view) === null;
}
