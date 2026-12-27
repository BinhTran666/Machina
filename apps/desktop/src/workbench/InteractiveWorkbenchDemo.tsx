import { useCallback, useEffect, useRef, useState } from "react";
import { cn } from "../design-system/cn";
import { Button } from "../design-system/primitives";
import {
  createDemoCatalog,
  createLoadingCatalog,
  createSelectionRequestGuard,
  reconcileSelectionAfterCatalogChange,
  reorderRepositories,
  type SessionKey,
  withHostConnection,
  withoutWorktree,
  type WorktreeCatalogState,
} from "../features/worktrees";
import { DemoSessionStandIn } from "./DemoSessionStandIn";
import { type SessionContext, Workbench, type WorkbenchDensity } from "./Workbench";

type DemoThemeId = "orca-dark" | "midnight-slate" | "editorial-light" | "high-contrast";

const INITIAL_SELECTION: SessionKey = { worktreeId: "oak", sessionId: "main" };

function buildOrderedDemoCatalog(order: "default" | "reverse"): WorktreeCatalogState {
  const base = createDemoCatalog();
  if (base.kind !== "ready" || order === "default") return base;
  return {
    ...base,
    repositories: reorderRepositories(base.repositories, "reverse"),
  };
}

export function InteractiveWorkbenchDemo({
  className,
  initialDensity = "comfortable",
}: {
  className?: string;
  initialDensity?: WorkbenchDensity;
}) {
  const [baseCatalog, setBaseCatalog] = useState<WorktreeCatalogState>(() => createDemoCatalog());
  const [isSimulatingLoading, setIsSimulatingLoading] = useState(false);
  const [selection, setSelection] = useState<SessionKey | null>(INITIAL_SELECTION);
  const [filterQuery, setFilterQuery] = useState("");
  const [collapsedRepoIds, setCollapsedRepoIds] = useState<ReadonlySet<string>>(() => new Set());
  const [density, setDensity] = useState<WorkbenchDensity>(initialDensity);
  const [themeOverride, setThemeOverride] = useState<DemoThemeId | null>(null);
  const [orderMode, setOrderMode] = useState<"default" | "reverse">("default");
  const [switchHistory, setSwitchHistory] = useState<readonly string[]>(() => ["oak/main"]);
  const [raceNotice, setRaceNotice] = useState<string | null>(null);

  const catalog = isSimulatingLoading
    ? createLoadingCatalog("Syncing worktrees from execution hosts…")
    : baseCatalog;

  const guardRef = useRef(createSelectionRequestGuard());
  const hostRetryGenRef = useRef<Map<string, number>>(new Map());
  const timersRef = useRef<number[]>([]);

  const bumpHostRetryGen = useCallback((hostId: string): number => {
    const next = (hostRetryGenRef.current.get(hostId) ?? 0) + 1;
    hostRetryGenRef.current.set(hostId, next);
    return next;
  }, []);

  const clearPendingTimers = useCallback(() => {
    for (const timer of timersRef.current) window.clearTimeout(timer);
    timersRef.current = [];
  }, []);

  useEffect(() => () => clearPendingTimers(), [clearPendingTimers]);

  const commitSelection = useCallback((next: SessionKey) => {
    setSelection(next);
    const label = `${next.worktreeId}/${next.sessionId}`;
    setSwitchHistory((prev) => [label, ...prev].slice(0, 6));
  }, []);

  const handleSelectSession = useCallback(
    (key: SessionKey) => {
      const token = guardRef.current.begin(key);
      if (!guardRef.current.canCommit(token, key)) return;
      commitSelection(key);
      setRaceNotice(null);
    },
    [commitSelection],
  );

  const handleToggleRepo = useCallback((repoId: string) => {
    setCollapsedRepoIds((prev) => {
      const next = new Set(prev);
      if (next.has(repoId)) next.delete(repoId);
      else next.add(repoId);
      return next;
    });
  }, []);

  const handleReorder = () => {
    const nextOrder = orderMode === "default" ? "reverse" : "default";
    setOrderMode(nextOrder);
    setBaseCatalog((prev) => {
      if (prev.kind !== "ready") return prev;
      if (nextOrder === "reverse") {
        return {
          ...prev,
          repositories: reorderRepositories(prev.repositories, "reverse"),
        };
      }
      const restored = buildOrderedDemoCatalog("default");
      if (restored.kind !== "ready") return prev;
      const presentIds = new Set(
        prev.repositories.flatMap((repo) => repo.worktrees.map((wt) => wt.id)),
      );
      return {
        ...prev,
        repositories: restored.repositories.map((repo) => ({
          ...repo,
          worktrees: repo.worktrees.filter((wt) => presentIds.has(wt.id)),
        })),
      };
    });
  };

  const pineHostUnavailable =
    catalog.kind === "ready" &&
    catalog.hosts["host-wsl"]?.connection.kind !== "connected" &&
    catalog.hosts["host-wsl"] !== undefined;

  const handleTogglePineLoss = () => {
    bumpHostRetryGen("host-wsl");
    setBaseCatalog((prev) => {
      if (prev.kind !== "ready") return prev;
      if (prev.hosts["host-wsl"]?.connection.kind === "connected") {
        return withHostConnection(prev, "host-wsl", {
          kind: "unavailable",
          reason: "Simulated WSL relay transport drop.",
          lastSeenLabel: "just now",
        });
      }
      return withHostConnection(prev, "host-wsl", {
        kind: "connected",
        latencyMs: 19,
      });
    });
  };

  const handleRetryHost = useCallback(
    (hostId: string) => {
      const retryGen = bumpHostRetryGen(hostId);
      setBaseCatalog((prev) => {
        if (prev.kind !== "ready") return prev;
        return withHostConnection(prev, hostId, { kind: "reconnecting", attempt: 1 });
      });
      const timer = window.setTimeout(() => {
        if (hostRetryGenRef.current.get(hostId) !== retryGen) return;
        setBaseCatalog((prev) => {
          if (prev.kind !== "ready") return prev;
          return withHostConnection(prev, hostId, { kind: "connected", latencyMs: 18 });
        });
      }, 280);
      timersRef.current.push(timer);
    },
    [bumpHostRetryGen],
  );

  const handleToggleLoading = () => {
    setIsSimulatingLoading((prev) => !prev);
  };

  const handleRemoveActive = () => {
    if (catalog.kind !== "ready" || selection === null) return;
    const nextCatalog = withoutWorktree(baseCatalog, selection.worktreeId);
    const nextSelection = reconcileSelectionAfterCatalogChange(nextCatalog, selection);
    if (nextSelection === null) guardRef.current.begin(null);
    setBaseCatalog(nextCatalog);
    setSelection(nextSelection);
  };

  const handleSimulateStaleOak = () => {
    const staleKey: SessionKey = { worktreeId: "oak", sessionId: "review" };
    const newerKey: SessionKey = { worktreeId: "pine", sessionId: "main" };
    const staleToken = guardRef.current.begin(staleKey);
    const newerToken = guardRef.current.begin(newerKey);
    if (guardRef.current.canCommit(newerToken, newerKey)) {
      commitSelection(newerKey);
    }
    setRaceNotice("Pending late oak/review response; pine/main is active.");
    const timer = window.setTimeout(() => {
      const committed = guardRef.current.canCommit(staleToken, staleKey);
      if (!committed) {
        setRaceNotice("Blocked stale oak/review response; kept pine/main.");
      }
    }, 220);
    timersRef.current.push(timer);
  };

  const handleReset = () => {
    clearPendingTimers();
    hostRetryGenRef.current.clear();
    guardRef.current = createSelectionRequestGuard();
    setBaseCatalog(createDemoCatalog());
    setIsSimulatingLoading(false);
    setSelection(INITIAL_SELECTION);
    setFilterQuery("");
    setCollapsedRepoIds(new Set());
    setDensity(initialDensity);
    setOrderMode("default");
    setSwitchHistory(["oak/main"]);
    setRaceNotice(null);
    setThemeOverride(null);
  };

  const renderSession = useCallback(
    (context: SessionContext) => (
      <DemoSessionStandIn
        worktreeId={context.worktreeId}
        sessionId={context.sessionId}
        switchHistory={switchHistory}
        demoLabel="Demo"
      />
    ),
    [switchHistory],
  );

  return (
    <div
      data-slot="interactive-workbench-demo"
      data-theme={themeOverride ?? undefined}
      className={cn(
        "flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden bg-canvas text-fg",
        themeOverride !== null && themeOverride !== "editorial-light" ? "dark" : undefined,
        className,
      )}
    >
      <div
        role="toolbar"
        aria-label="Demo controls"
        className="flex shrink-0 flex-wrap items-center gap-1 border-b border-line-subtle bg-surface px-2 py-1.5 text-xs"
      >
        <span className="inline-flex shrink-0 items-center rounded-xs border border-line-subtle bg-elevated px-1.5 py-0.5 font-semibold text-fg">
          Demo
        </span>
        <Button
          variant={density === "compact" ? "secondary" : "ghost"}
          size="xs"
          aria-pressed={density === "compact"}
          onClick={() => setDensity(density === "compact" ? "comfortable" : "compact")}
        >
          {density === "compact" ? "Density: Compact" : "Density: Comfortable"}
        </Button>
        <Button
          variant={themeOverride === "orca-dark" ? "secondary" : "ghost"}
          size="xs"
          onClick={() => setThemeOverride("orca-dark")}
        >
          Orca Dark
        </Button>
        <Button
          variant={themeOverride === "midnight-slate" ? "secondary" : "ghost"}
          size="xs"
          onClick={() => setThemeOverride("midnight-slate")}
        >
          Slate
        </Button>
        <Button
          variant={themeOverride === "editorial-light" ? "secondary" : "ghost"}
          size="xs"
          onClick={() => setThemeOverride("editorial-light")}
        >
          Light
        </Button>
        <Button
          variant={themeOverride === "high-contrast" ? "secondary" : "ghost"}
          size="xs"
          onClick={() => setThemeOverride("high-contrast")}
        >
          High contrast
        </Button>
        <Button variant="outline" size="xs" onClick={handleReorder}>
          {orderMode === "default" ? "Reorder list" : "Default order"}
        </Button>
        <Button
          variant={pineHostUnavailable ? "secondary" : "outline"}
          size="xs"
          disabled={catalog.kind !== "ready"}
          onClick={handleTogglePineLoss}
        >
          {pineHostUnavailable ? "Recover pine" : "Simulate pine loss"}
        </Button>
        <Button
          variant="outline"
          size="xs"
          disabled={catalog.kind !== "ready"}
          onClick={handleSimulateStaleOak}
        >
          Simulate stale oak
        </Button>
        <Button variant="outline" size="xs" onClick={handleToggleLoading}>
          {catalog.kind === "loading" ? "Restore catalog" : "Simulate loading"}
        </Button>
        <Button
          variant="outline"
          size="xs"
          disabled={catalog.kind !== "ready" || selection === null}
          onClick={handleRemoveActive}
        >
          Remove active
        </Button>
        <Button variant="ghost" size="xs" onClick={handleReset}>
          Reset demo
        </Button>
        {raceNotice ? (
          <span
            data-slot="demo-race-notice"
            aria-live="polite"
            className="ml-auto rounded-sm border border-line-subtle bg-elevated px-2 py-0.5 font-mono text-fg"
          >
            {raceNotice}
          </span>
        ) : null}
      </div>

      <Workbench
        catalog={catalog}
        selection={selection}
        onSelectSession={handleSelectSession}
        renderSession={renderSession}
        filterQuery={filterQuery}
        onFilterQueryChange={setFilterQuery}
        collapsedRepoIds={collapsedRepoIds}
        onToggleRepo={handleToggleRepo}
        onRetryHost={handleRetryHost}
        density={density}
        demoLabel="Demo"
        loadingDelayMs={0}
        className="min-h-0 flex-1 rounded-none border-0"
      />
    </div>
  );
}
