import { invoke, isTauri } from "@tauri-apps/api/core";
import { FolderPlus } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ExecutionHost, ShellInfo } from "../bindings/bindings";
import { Button } from "../design-system/primitives";
import {
  type AgentHostClient,
  type AgentSelection,
  ChatSessionProvider,
  type SessionSnapshotSource,
  useLiveChatController,
} from "../features/chat";
import { createTauriHostClient } from "../features/chat/host-client";
import { createSelectionRequestGuard, type SessionKey } from "../features/worktrees";
import { type SessionContext, Workbench, type WorkbenchDensity } from "../workbench";
import { LiveSessionSlot } from "./LiveSessionSlot";
import { createSessionJournalCache } from "./session-journal-cache";
import { ShellCheck } from "./ShellCheck";
import { ShellUnavailableView } from "./ShellUnavailableView";
import { toWorktreeCatalogState } from "./workspace-catalog-projection";
import { restoreWorkspaceState, saveWorkspaceState } from "./workspace-persistence";
import {
  addSessionToWorktree,
  advanceSessionAttempt,
  bindSessionScope,
  openWorktreeInState,
  type ProductionWorkspaceState,
  shellInfoToExecutionHost,
} from "./workspace-state";
import { WorktreeLaunchForm } from "./WorktreeLaunchForm";

type ShellProbeState =
  | { readonly kind: "checking" }
  | { readonly kind: "ready"; readonly info: ShellInfo; readonly localHost: ExecutionHost }
  | { readonly kind: "browser" }
  | { readonly kind: "error" };

export type DesktopAppProps = {
  readonly hostClient?: AgentHostClient | undefined;
  readonly probeShellInfo?: (() => Promise<ShellInfo | null>) | undefined;
  readonly snapshotSource?: SessionSnapshotSource | undefined;
  readonly storage?: Storage | null | undefined;
  readonly initialWorkspace?: ProductionWorkspaceState | undefined;
  readonly density?: WorkbenchDensity | undefined;
  readonly draftSaveDebounceMs?: number | undefined;
};

async function defaultProbeShellInfo(): Promise<ShellInfo | null> {
  if (!isTauri()) return null;
  return invoke<ShellInfo>("shell_info");
}

function getDefaultStorage(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.sessionStorage : null;
  } catch {
    // reason: private or sandboxed contexts without sessionStorage run in memory only.
    return null;
  }
}

type ConnectedWorkbenchProps = {
  readonly shellInfo: ShellInfo;
  readonly localHost: ExecutionHost;
  readonly hostClient: AgentHostClient;
  readonly storage: Storage | null;
  readonly initialWorkspace?: ProductionWorkspaceState | undefined;
  readonly density: WorkbenchDensity;
};

function ConnectedWorkbench({
  shellInfo,
  localHost,
  hostClient,
  storage,
  initialWorkspace,
  density,
}: ConnectedWorkbenchProps) {
  const controller = useLiveChatController();
  const [workspace, setWorkspace] = useState<ProductionWorkspaceState>(
    () => initialWorkspace ?? restoreWorkspaceState(storage, localHost),
  );
  const [filterQuery, setFilterQuery] = useState("");
  const [collapsedRepoIds, setCollapsedRepoIds] = useState<ReadonlySet<string>>(() => new Set());
  const [addingWorktree, setAddingWorktree] = useState(false);
  const guardRef = useRef(createSelectionRequestGuard());

  useEffect(() => {
    saveWorkspaceState(storage, workspace);
  }, [storage, workspace]);

  const liveStore = controller.getStore();
  const catalog = useMemo(
    () => toWorktreeCatalogState(workspace, liveStore, shellInfo),
    [liveStore, shellInfo, workspace],
  );

  const handleSelectSession = useCallback((key: SessionKey) => {
    const token = guardRef.current.begin(key);
    if (!guardRef.current.canCommit(token, key)) return;
    setAddingWorktree(false);
    setWorkspace((prev) => ({ ...prev, selection: key }));
  }, []);

  const handleToggleRepo = useCallback((repoId: string) => {
    setCollapsedRepoIds((prev) => {
      const next = new Set(prev);
      if (next.has(repoId)) next.delete(repoId);
      else next.add(repoId);
      return next;
    });
  }, []);

  const handleOpenWorktree = useCallback(
    (input: {
      readonly worktreeId: string;
      readonly host: ExecutionHost;
      readonly repositoryName?: string | undefined;
    }) => {
      setAddingWorktree(false);
      setWorkspace((prev) => openWorktreeInState(prev, input));
    },
    [],
  );

  const handleNewSession = useCallback(() => {
    const activeWorktreeId = workspace.selection?.worktreeId;
    if (!activeWorktreeId) return;
    setAddingWorktree(false);
    setWorkspace((prev) => addSessionToWorktree(prev, activeWorktreeId).state);
  }, [workspace.selection?.worktreeId]);

  const handleStartSession = useCallback(
    (worktreeId: string, sessionId: string, selection: AgentSelection) => {
      setWorkspace((prev) => bindSessionScope(prev, { worktreeId, sessionId, selection }).state);
    },
    [],
  );

  const handleLaunchNewProfileSession = useCallback(
    (worktreeId: string, selection: AgentSelection) => {
      setWorkspace((prev) => {
        const added = addSessionToWorktree(prev, worktreeId);
        if (!added.sessionId) return prev;
        return bindSessionScope(added.state, {
          worktreeId,
          sessionId: added.sessionId,
          selection,
        }).state;
      });
    },
    [],
  );

  const handleReconnectSession = useCallback((worktreeId: string, sessionId: string) => {
    setWorkspace((prev) => advanceSessionAttempt(prev, { worktreeId, sessionId }).state);
  }, []);

  // Native connection binds to the local host until a WSL relay route is wired.
  const allowWslOption = false;

  const renderSession = useCallback(
    (context: SessionContext) => {
      if (addingWorktree) {
        return (
          <WorktreeLaunchForm
            hosts={workspace.hosts}
            allowWslOption={allowWslOption}
            onOpenWorktree={handleOpenWorktree}
            onCancel={() => setAddingWorktree(false)}
          />
        );
      }
      const worktree = workspace.worktrees.find((wt) => wt.id === context.worktreeId);
      const sessionEntry = worktree?.sessions.find((s) => s.id === context.sessionId);
      if (!worktree || !sessionEntry) return null;
      return (
        <LiveSessionSlot
          key={`${worktree.id}:${sessionEntry.id}`}
          worktree={worktree}
          sessionEntry={sessionEntry}
          hosts={workspace.hosts}
          hostClient={hostClient}
          density={density}
          onStartSession={handleStartSession}
          onLaunchNewProfileSession={handleLaunchNewProfileSession}
          onReconnectSession={handleReconnectSession}
        />
      );
    },
    [
      addingWorktree,
      allowWslOption,
      density,
      handleLaunchNewProfileSession,
      handleOpenWorktree,
      handleReconnectSession,
      handleStartSession,
      hostClient,
      workspace.hosts,
      workspace.worktrees,
    ],
  );

  const emptyWorktreeState = (
    <WorktreeLaunchForm
      hosts={workspace.hosts}
      allowWslOption={allowWslOption}
      onOpenWorktree={handleOpenWorktree}
    />
  );

  const navigatorFooter = ({ closeOverlays }: { readonly closeOverlays: () => void }) => (
    <Button
      variant="outline"
      size="sm"
      data-open-worktree-button
      className="w-full justify-start"
      onClick={() => {
        closeOverlays();
        setAddingWorktree(true);
      }}
    >
      <FolderPlus aria-hidden className="size-3.5" />
      Add worktree
    </Button>
  );

  return (
    <Workbench
      catalog={catalog}
      selection={workspace.selection}
      onSelectSession={handleSelectSession}
      onNewSession={handleNewSession}
      renderSession={renderSession}
      filterQuery={filterQuery}
      onFilterQueryChange={setFilterQuery}
      collapsedRepoIds={collapsedRepoIds}
      onToggleRepo={handleToggleRepo}
      emptyState={emptyWorktreeState}
      navigatorFooter={navigatorFooter}
      density={density}
      demoLabel={null}
      headerMode="tabs"
      className="h-full rounded-none border-0"
    />
  );
}

/**
 * Production desktop composition root wiring real Workbench, worktree selection,
 * host/provider/profile/model discovery, live ChatPane, and createTauriHostClient().
 * Never falls back to seeded catalogs or the simulated chat runtime.
 */
export function DesktopApp({
  hostClient,
  probeShellInfo = defaultProbeShellInfo,
  snapshotSource,
  storage,
  initialWorkspace,
  density = "comfortable",
  draftSaveDebounceMs = 200,
}: DesktopAppProps) {
  const resolvedStorage = useMemo(
    () => (storage === undefined ? getDefaultStorage() : storage),
    [storage],
  );
  const journal = useMemo(() => {
    const baseClient = hostClient ?? createTauriHostClient();
    return createSessionJournalCache(baseClient, {
      storage: resolvedStorage,
      externalSnapshotSource: snapshotSource,
    });
  }, [hostClient, resolvedStorage, snapshotSource]);

  const [probeToken, setProbeToken] = useState(0);
  const [probe, setProbe] = useState<ShellProbeState>({ kind: "checking" });
  const [showDiagnostics, setShowDiagnostics] = useState(false);

  useEffect(() => {
    let active = true;
    void probeShellInfo().then(
      (info) => {
        if (!active) return;
        if (info === null) {
          setProbe({ kind: "browser" });
          return;
        }
        setProbe({ kind: "ready", info, localHost: shellInfoToExecutionHost(info) });
      },
      () => {
        if (!active) return;
        setProbe({ kind: "error" });
      },
    );
    return () => {
      active = false;
    };
  }, [probeShellInfo, probeToken]);

  if (showDiagnostics) {
    return (
      <div className="flex h-full min-h-0 w-full flex-col overflow-auto bg-canvas text-fg">
        <div className="flex shrink-0 items-center justify-between border-b border-line-subtle bg-surface px-4 py-2">
          <span className="text-xs font-semibold text-fg">Shell diagnostics</span>
          <Button variant="ghost" size="xs" onClick={() => setShowDiagnostics(false)}>
            Back to workbench
          </Button>
        </div>
        <div className="min-h-0 flex-1 overflow-auto">
          <ShellCheck />
        </div>
      </div>
    );
  }

  if (probe.kind !== "ready") {
    return (
      <ShellUnavailableView
        kind={probe.kind}
        onOpenDiagnostics={() => setShowDiagnostics(true)}
        onRetry={() => {
          setProbe({ kind: "checking" });
          setProbeToken((n) => n + 1);
        }}
      />
    );
  }

  return (
    <ChatSessionProvider
      hostClient={journal.client}
      snapshotSource={journal.snapshotSource}
      draftSaveDebounceMs={draftSaveDebounceMs}
    >
      <ConnectedWorkbench
        shellInfo={probe.info}
        localHost={probe.localHost}
        hostClient={journal.client}
        storage={resolvedStorage}
        initialWorkspace={initialWorkspace}
        density={density}
      />
    </ChatSessionProvider>
  );
}
