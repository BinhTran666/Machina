import type { Delivery, SessionError, StopReason } from "../../../bindings/bindings";
import type { ChatView, LiveTurn } from "../session-contract";
import { toSessionKey } from "../session-identity";
import { type ParsedDiff, summarizeDiffFiles } from "./diff-patch";
import {
  formatHostLabel,
  formatSessionErrorMessage,
  getPendingInvalidReason,
  isPendingActionable,
  mergeToolOutput,
  type ProjectedChildTask,
  type ProjectedReceipt,
  type ProjectedReceiptStatus,
  type ProjectedToolCall,
  type ProjectedTranscript,
  type ProjectedTurn,
  type ProjectedTurnItem,
  type ProjectedTurnStatus,
  toTurnKey,
  type TranscriptAttachment,
} from "./transcript-model";
import {
  applyDiffUpdate,
  applyToolUpdate,
  extractUnknownKind,
  finalizeReceipts,
  type MutableReceipt,
  type MutableTool,
} from "./transcript-updates";

export {
  formatHostLabel,
  formatSessionErrorMessage,
  isPendingActionable,
  mergeToolOutput,
  toTurnKey,
};
export type {
  ProjectedChildTask,
  ProjectedReceipt,
  ProjectedReceiptStatus,
  ProjectedToolCall,
  ProjectedTranscript,
  ProjectedTurn,
  ProjectedTurnItem,
  ProjectedTurnStatus,
  TranscriptAttachment,
};

function projectSingleTurn(
  liveTurn: LiveTurn,
  activePending: ChatView["pending"],
  attachments: readonly TranscriptAttachment[],
): ProjectedTurn {
  const turnKey = toTurnKey(liveTurn.turn);
  const items: (ProjectedTurnItem | null)[] = [];
  const toolsById = new Map<string, { itemIndex: number; state: MutableTool }>();
  const standaloneDiffs = new Map<string, number>();
  const childTasks = new Map<string, ProjectedChildTask>();
  const receiptsById = new Map<string, MutableReceipt>();
  const allDiffs: ParsedDiff[] = [];

  let planItemIndex: number | null = null;
  let childGroupIndex: number | null = null;
  let activeTextIndex: number | null = null;
  let delivery: Delivery | null = null;
  let context: { readonly used: number; readonly limit: number } | null = null;
  let stopReason: StopReason | null = null;
  let error: SessionError | null = null;
  let seq = 0;

  const nextId = (tag: string): string => {
    seq += 1;
    return `${turnKey}:${tag}:${seq}`;
  };

  for (const update of liveTurn.updates) {
    switch (update.kind) {
      case "delivery":
        delivery = update.state;
        break;
      case "context":
        context = { used: update.used, limit: update.limit };
        break;
      case "text": {
        if (activeTextIndex !== null) {
          const existing = items[activeTextIndex];
          if (existing?.kind === "text") {
            items[activeTextIndex] = { ...existing, text: `${existing.text}${update.delta}` };
            break;
          }
        }
        activeTextIndex = items.length;
        items.push({ kind: "text", id: nextId("text"), text: update.delta });
        break;
      }
      case "tool":
        activeTextIndex = null;
        applyToolUpdate(turnKey, items, toolsById, standaloneDiffs, update);
        break;
      case "diff": {
        const addedStandalone = applyDiffUpdate(
          turnKey,
          items,
          toolsById,
          standaloneDiffs,
          allDiffs,
          nextId("diff"),
          update,
        );
        if (addedStandalone) activeTextIndex = null;
        break;
      }
      case "plan": {
        activeTextIndex = null;
        const item: ProjectedTurnItem = {
          kind: "plan",
          id: `plan:${turnKey}`,
          steps: update.steps,
        };
        if (planItemIndex !== null) items[planItemIndex] = item;
        else {
          planItemIndex = items.length;
          items.push(item);
        }
        break;
      }
      case "childWork": {
        activeTextIndex = null;
        childTasks.set(update.taskId, {
          taskId: update.taskId,
          title: update.title,
          status: update.status,
        });
        const item: ProjectedTurnItem = {
          kind: "childWork",
          id: `child:${turnKey}`,
          tasks: Array.from(childTasks.values()),
        };
        if (childGroupIndex !== null) items[childGroupIndex] = item;
        else {
          childGroupIndex = items.length;
          items.push(item);
        }
        break;
      }
      case "permissionRequested":
        receiptsById.set(update.requestId, {
          kind: "permission",
          requestId: update.requestId,
          toolCallId: update.toolCallId,
          action: update.action,
          target: update.target,
          status: "pending",
        });
        break;
      case "permissionResolved": {
        const existing = receiptsById.get(update.requestId);
        if (existing?.kind === "permission") existing.status = update.decision;
        break;
      }
      case "inputRequested":
        receiptsById.set(update.requestId, {
          kind: "input",
          requestId: update.requestId,
          prompt: update.prompt,
          status: "pending",
        });
        break;
      case "inputResolved": {
        const existing = receiptsById.get(update.requestId);
        if (existing?.kind === "input") existing.status = "resolved";
        break;
      }
      case "completed":
        stopReason = update.reason;
        break;
      case "failed":
        error = update.error;
        break;
      default:
        activeTextIndex = null;
        items.push({ kind: "unknown", id: nextId("unknown"), rawKind: extractUnknownKind(update) });
        break;
    }
  }

  const { isPendingInThisTurn, receipts } = finalizeReceipts(turnKey, activePending, receiptsById);
  const status: ProjectedTurnStatus =
    error !== null || stopReason === "error"
      ? "failed"
      : stopReason === "cancelled"
        ? "cancelled"
        : stopReason !== null
          ? "completed"
          : isPendingInThisTurn
            ? "waiting"
            : "streaming";

  return {
    turnKey,
    turn: liveTurn.turn,
    prompt: liveTurn.prompt,
    attachments,
    delivery,
    items: items.filter((item): item is ProjectedTurnItem => item !== null),
    diffSummary: summarizeDiffFiles(allDiffs),
    context,
    receipts,
    stopReason,
    error,
    status,
  };
}

/**
 * Projects a controlled ChatView into ordered, deduplicated transcript state
 * with strict turn/tool/task identity and read-only historical receipts.
 */
export function projectChatView(
  view: ChatView,
  turnAttachments?: Readonly<Record<string, readonly TranscriptAttachment[]>>,
): ProjectedTranscript {
  const pendingInvalidReason = getPendingInvalidReason(view);
  const pendingActionable = view.pending !== null && pendingInvalidReason === null;
  const activePending = pendingActionable ? view.pending : null;

  return {
    sessionKey: toSessionKey(view.scope),
    hostLabel: formatHostLabel(view.scope.host),
    turns: view.turns.map((turn) =>
      projectSingleTurn(turn, activePending, turnAttachments?.[toTurnKey(turn.turn)] ?? []),
    ),
    pendingActionable,
    pendingInvalidReason,
  };
}
