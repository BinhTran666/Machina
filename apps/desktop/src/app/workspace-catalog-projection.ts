import type { ShellInfo } from "../bindings/bindings";
import { formatHostLabel, toSessionKey } from "../features/chat";
import type { LiveChatStoreState } from "../features/chat/interaction/live-session-types";
import type {
  ExecutionHost as WorkbenchHost,
  RepositoryGroup,
  SessionActivity,
  WorktreeCatalogState,
  WorktreeRecord,
  WorktreeSession,
} from "../features/worktrees";
import {
  type ProductionSessionEntry,
  type ProductionWorkspaceState,
  toHostId,
} from "./workspace-state";

function deriveSessionActivity(
  entry: ProductionSessionEntry,
  liveStore: LiveChatStoreState,
): { readonly activity: SessionActivity; readonly modelLabel?: string | undefined } {
  if (!entry.scope) return { activity: "idle" };
  const live = liveStore.sessions[toSessionKey(entry.scope)];
  if (!live) return { activity: "idle" };
  const modelLabel = live.model?.modelId;
  if (live.connectionStatus === "disconnected" || live.connectionStatus === "stale") {
    return { activity: "error", modelLabel };
  }
  if (live.pending !== null) return { activity: "waiting", modelLabel };
  if (live.activeTurn !== null) return { activity: "running", modelLabel };
  if (live.notice.kind === "known_failure" || live.notice.kind === "session_failed") {
    return { activity: "error", modelLabel };
  }
  return { activity: "idle", modelLabel };
}

/** Projects production workspace and live chat state into Workbench's WorktreeCatalogState. */
export function toWorktreeCatalogState(
  state: ProductionWorkspaceState,
  liveStore: LiveChatStoreState,
  shellInfo: ShellInfo | null,
): WorktreeCatalogState {
  const hosts: Record<string, WorkbenchHost> = {};
  for (const host of state.hosts) {
    const id = toHostId(host);
    const label = formatHostLabel(host);
    hosts[id] = {
      id,
      label,
      shortLabel: label,
      kind: host.kind,
      detail: shellInfo ? `${shellInfo.arch} · protocol v${shellInfo.protocolVersion}` : label,
      connection: shellInfo
        ? { kind: "connected", latencyMs: 0 }
        : {
            kind: "unavailable",
            reason: "Native shell transport is not connected.",
            lastSeenLabel: "offline",
          },
    };
  }

  const repoMap = new Map<string, WorktreeRecord[]>();
  const repoNames = new Map<string, string>();
  for (const wt of state.worktrees) {
    repoNames.set(wt.repositoryId, wt.repositoryName);
    const sessions: WorktreeSession[] = wt.sessions.map((entry) => {
      const { activity, modelLabel } = deriveSessionActivity(entry, liveStore);
      return {
        id: entry.id,
        title: entry.title,
        activity,
        runtimeLabel: entry.scope
          ? `${entry.scope.providerId} · #${entry.scope.profileId}`
          : "Setup",
        updatedLabel: entry.scope ? entry.scope.attemptId : "Not started",
        ...(modelLabel ? { modelLabel } : {}),
        summary: entry.scope
          ? `${formatHostLabel(entry.scope.host)} · ${entry.scope.worktreeId}`
          : `Select a host agent for ${wt.path}`,
      };
    });
    const record: WorktreeRecord = {
      id: wt.id,
      repositoryId: wt.repositoryId,
      name: wt.name,
      branch: wt.branch,
      baseBranch: wt.branch,
      path: wt.path,
      hostId: wt.hostId,
      ahead: 0,
      behind: 0,
      changedFiles: [],
      sessions,
    };
    const list = repoMap.get(wt.repositoryId) ?? [];
    list.push(record);
    repoMap.set(wt.repositoryId, list);
  }

  const repositories: RepositoryGroup[] = Array.from(repoMap.entries()).map(([id, worktrees]) => ({
    id,
    name: repoNames.get(id) ?? id,
    remoteLabel: "local",
    worktrees,
  }));

  return { kind: "ready", hosts, repositories };
}
