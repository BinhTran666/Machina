import type { RequestId, ToolCallId, ToolStatus, TurnUpdate } from "../../../bindings/bindings";
import type { ChatView } from "../session-contract";
import { type ParsedDiff, parseDiffPatch } from "./diff-patch";
import {
  mergeToolOutput,
  type ProjectedReceipt,
  type ProjectedReceiptStatus,
  type ProjectedTurnItem,
  toTurnKey,
} from "./transcript-model";

export type MutableReceipt =
  | {
      kind: "permission";
      requestId: RequestId;
      toolCallId: ToolCallId;
      action: string;
      target: string;
      status: ProjectedReceiptStatus | "pending";
    }
  | {
      kind: "input";
      requestId: RequestId;
      prompt: string;
      status: ProjectedReceiptStatus | "pending";
    };

export type MutableTool = {
  toolCallId: ToolCallId;
  title: string;
  status: ToolStatus;
  output: string;
  diffs: ParsedDiff[];
};

export function extractUnknownKind(value: never): string {
  const raw: unknown = value;
  if (typeof raw === "object" && raw !== null && "kind" in raw && typeof raw.kind === "string") {
    return raw.kind;
  }
  return "unknown";
}

export function upsertDiff(list: ParsedDiff[], next: ParsedDiff): void {
  const idx = list.findIndex((item) => item.path === next.path);
  if (idx >= 0) {
    list[idx] = next;
  } else {
    list.push(next);
  }
}

export function applyToolUpdate(
  turnKey: string,
  items: (ProjectedTurnItem | null)[],
  toolsById: Map<string, { itemIndex: number; state: MutableTool }>,
  standaloneDiffs: Map<string, number>,
  update: Extract<TurnUpdate, { kind: "tool" }>,
): void {
  const found = toolsById.get(update.toolCallId);
  if (found) {
    found.state.title = update.title.length > 0 ? update.title : found.state.title;
    found.state.status = update.status;
    found.state.output = mergeToolOutput(found.state.output, update.output);
    items[found.itemIndex] = {
      kind: "tool",
      id: `tool:${turnKey}:${update.toolCallId}`,
      tool: { ...found.state, diffs: [...found.state.diffs] },
    };
    return;
  }
  const adoptedDiffs: ParsedDiff[] = [];
  for (const [diffKey, idx] of standaloneDiffs) {
    const existing = items[idx];
    if (existing?.kind === "diff" && existing.diff.toolCallId === update.toolCallId) {
      upsertDiff(adoptedDiffs, existing.diff);
      items[idx] = null;
      standaloneDiffs.delete(diffKey);
    }
  }
  const state: MutableTool = {
    toolCallId: update.toolCallId,
    title: update.title.length > 0 ? update.title : "Tool call",
    status: update.status,
    output: update.output,
    diffs: adoptedDiffs,
  };
  toolsById.set(update.toolCallId, { itemIndex: items.length, state });
  items.push({
    kind: "tool",
    id: `tool:${turnKey}:${update.toolCallId}`,
    tool: { ...state, diffs: [...adoptedDiffs] },
  });
}

export function applyDiffUpdate(
  turnKey: string,
  items: (ProjectedTurnItem | null)[],
  toolsById: Map<string, { itemIndex: number; state: MutableTool }>,
  standaloneDiffs: Map<string, number>,
  allDiffs: ParsedDiff[],
  diffKeyPrefix: string,
  update: Extract<TurnUpdate, { kind: "diff" }>,
): boolean {
  const parsed = parseDiffPatch(update.toolCallId, update.path, update.patch, diffKeyPrefix);
  upsertDiff(allDiffs, parsed);
  const diffKey = JSON.stringify([update.toolCallId, update.path]);
  const owner = toolsById.get(update.toolCallId);
  if (owner) {
    const retiredIndex = standaloneDiffs.get(diffKey);
    if (retiredIndex !== undefined) {
      items[retiredIndex] = null;
      standaloneDiffs.delete(diffKey);
    }
    upsertDiff(owner.state.diffs, parsed);
    items[owner.itemIndex] = {
      kind: "tool",
      id: `tool:${turnKey}:${update.toolCallId}`,
      tool: { ...owner.state, diffs: [...owner.state.diffs] },
    };
    return false;
  }
  const existingIndex = standaloneDiffs.get(diffKey);
  const item: ProjectedTurnItem = {
    kind: "diff",
    id: `diff:${turnKey}:${diffKey}`,
    diff: parsed,
  };
  if (existingIndex !== undefined) {
    items[existingIndex] = item;
  } else {
    standaloneDiffs.set(diffKey, items.length);
    items.push(item);
  }
  return true;
}

export function finalizeReceipts(
  turnKey: string,
  activePending: ChatView["pending"],
  receiptsById: Map<string, MutableReceipt>,
): { readonly isPendingInThisTurn: boolean; readonly receipts: readonly ProjectedReceipt[] } {
  const isPendingInThisTurn = activePending !== null && toTurnKey(activePending.turn) === turnKey;
  const receipts: ProjectedReceipt[] = [];
  for (const receipt of receiptsById.values()) {
    const matchesActive =
      isPendingInThisTurn &&
      activePending.request.requestId === receipt.requestId &&
      ((activePending.request.kind === "permissionRequested" && receipt.kind === "permission") ||
        (activePending.request.kind === "inputRequested" && receipt.kind === "input"));
    if (receipt.status === "pending" && matchesActive) continue;
    receipts.push({
      ...receipt,
      status: receipt.status === "pending" ? "expired" : receipt.status,
    });
  }
  return { isPendingInThisTurn, receipts };
}
