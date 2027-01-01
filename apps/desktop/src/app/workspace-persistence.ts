import type { ExecutionHost, SessionScope } from "../bindings/bindings";
import { decodeSessionScope } from "../features/chat";
import {
  createEmptyWorkspaceState,
  isSameHost,
  type ProductionSessionEntry,
  type ProductionWorkspaceState,
  type ProductionWorktreeEntry,
  toHostId,
} from "./workspace-state";

export const WORKSPACE_STORAGE_KEY = "machina.desktop.workspace.v1";

function ensureHost(
  hosts: readonly ExecutionHost[],
  host: ExecutionHost,
): readonly ExecutionHost[] {
  return hosts.some((existing) => isSameHost(existing, host)) ? hosts : [...hosts, host];
}

export function saveWorkspaceState(storage: Storage | null, state: ProductionWorkspaceState): void {
  if (!storage) return;
  try {
    storage.setItem(WORKSPACE_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // reason: storage quota or restricted mode must not block interactive workspace use.
  }
}

export function restoreWorkspaceState(
  storage: Storage | null,
  localHost: ExecutionHost | null,
): ProductionWorkspaceState {
  const empty = createEmptyWorkspaceState(localHost);
  if (!storage) return empty;
  try {
    const raw = storage.getItem(WORKSPACE_STORAGE_KEY);
    if (!raw) return empty;
    const parsed = JSON.parse(raw) as Partial<ProductionWorkspaceState>;
    if (!Array.isArray(parsed.worktrees)) return empty;
    const worktrees: ProductionWorktreeEntry[] = [];
    let hosts: readonly ExecutionHost[] = localHost ? [localHost] : [];
    for (const wt of parsed.worktrees) {
      if (!wt || typeof wt.id !== "string" || typeof wt.path !== "string") continue;
      if (!wt.host || typeof wt.host.kind !== "string") continue;
      const sessions: ProductionSessionEntry[] = [];
      for (const s of Array.isArray(wt.sessions) ? wt.sessions : []) {
        if (!s || typeof s.id !== "string") continue;
        const baseCounter = typeof s.attemptCounter === "number" ? s.attemptCounter : 0;
        let restoredScope: SessionScope | null = null;
        let nextCounter = baseCounter;
        if (s.scope !== null && s.scope !== undefined) {
          nextCounter = baseCounter + 1;
          restoredScope = decodeSessionScope({
            ...s.scope,
            attemptId: `a${nextCounter}`,
          });
          hosts = ensureHost(hosts, restoredScope.host);
        }
        sessions.push({
          id: s.id,
          title: typeof s.title === "string" ? s.title : s.id,
          scope: restoredScope,
          capabilities: s.capabilities ?? null,
          initialModel: s.initialModel ?? null,
          modelOptions: Array.isArray(s.modelOptions) ? s.modelOptions : [],
          activeSelection: s.activeSelection ?? null,
          attemptCounter: nextCounter,
        });
      }
      hosts = ensureHost(hosts, wt.host);
      worktrees.push({
        id: wt.id,
        repositoryId: typeof wt.repositoryId === "string" ? wt.repositoryId : `repo:${wt.id}`,
        repositoryName: typeof wt.repositoryName === "string" ? wt.repositoryName : wt.id,
        name: typeof wt.name === "string" ? wt.name : wt.id,
        branch: typeof wt.branch === "string" ? wt.branch : "working-tree",
        path: wt.path,
        host: wt.host,
        hostId: toHostId(wt.host),
        sessions,
      });
    }
    const selection =
      parsed.selection &&
      typeof parsed.selection.worktreeId === "string" &&
      typeof parsed.selection.sessionId === "string"
        ? parsed.selection
        : null;
    const nextSessionOrdinal =
      typeof parsed.nextSessionOrdinal === "number" && parsed.nextSessionOrdinal >= 1
        ? parsed.nextSessionOrdinal
        : 1;
    return { hosts, worktrees, selection, nextSessionOrdinal };
  } catch {
    return empty;
  }
}
