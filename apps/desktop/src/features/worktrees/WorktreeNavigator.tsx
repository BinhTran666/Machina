import { ArrowLeft, ArrowRight, Compass, PanelLeft, Search, X } from "lucide-react";
import {
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useMemo,
  useRef,
  useState,
} from "react";
import { cn } from "../../design-system/cn";
import { modKeyLabel } from "../../design-system/platform-keys";
import { Button, DelayedLoadingStatus } from "../../design-system/primitives";
import { filterRepositories, nextKeyboardSessionKey } from "./filtering";
import {
  type SessionKey,
  sessionKeyEquals,
  sessionKeyToken,
  type WorktreeCatalogState,
} from "./model";
import { NavigatorTopSections } from "./NavigatorTopSections";
import { WorktreeGroupSection } from "./WorktreeGroupSection";

export type WorktreeNavigatorProps = {
  catalog: WorktreeCatalogState;
  selection: SessionKey | null;
  filterQuery: string;
  onFilterQueryChange: (next: string) => void;
  onSelectSession: (key: SessionKey) => void;
  collapsedRepoIds: ReadonlySet<string>;
  onToggleRepo: (repoId: string) => void;
  filterInputRef?: RefObject<HTMLInputElement | null>;
  density?: "compact" | "comfortable";
  demoLabel?: string | null;
  loadingDelayMs?: number;
  showLoadingSpinner?: boolean;
  showWorkspaceSections?: boolean;
  showTopUtilityBar?: boolean;
  onToggleCollapse?: () => void;
  navigatorExpanded?: boolean;
  searchPlaceholder?: string;
  footerSlot?: ReactNode;
  onClose?: () => void;
  className?: string;
};

function countRunningSessions(catalog: WorktreeCatalogState): number {
  if (catalog.kind !== "ready") return 0;
  let running = 0;
  for (const repository of catalog.repositories) {
    for (const worktree of repository.worktrees) {
      if (catalog.hosts[worktree.hostId]?.connection.kind !== "connected") continue;
      for (const session of worktree.sessions) {
        if (session.activity === "running") running += 1;
      }
    }
  }
  return running;
}

export function WorktreeNavigator({
  catalog,
  selection,
  filterQuery,
  onFilterQueryChange,
  onSelectSession,
  collapsedRepoIds,
  onToggleRepo,
  filterInputRef,
  density = "compact",
  loadingDelayMs = 200,
  showLoadingSpinner = true,
  showWorkspaceSections = true,
  showTopUtilityBar = true,
  onToggleCollapse,
  navigatorExpanded = true,
  searchPlaceholder = "Search",
  footerSlot,
  onClose,
  className,
}: WorktreeNavigatorProps) {
  const isCompact = density === "compact";
  const localInputRef = useRef<HTMLInputElement | null>(null);
  const rowRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const [focusedToken, setFocusedToken] = useState<string | null>(null);
  const [collapsedWorktreeIds, setCollapsedWorktreeIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  const handleToggleWorktreeAgents = (worktreeId: string) => {
    setCollapsedWorktreeIds((prev) => {
      const next = new Set(prev);
      if (next.has(worktreeId)) next.delete(worktreeId);
      else next.add(worktreeId);
      return next;
    });
  };

  const assignFilterInputRef = (node: HTMLInputElement | null) => {
    localInputRef.current = node;
    if (filterInputRef) {
      filterInputRef.current = node;
    }
  };

  const filterResult = useMemo(() => {
    if (catalog.kind !== "ready") return null;
    return filterRepositories(catalog.repositories, filterQuery, collapsedRepoIds, selection);
  }, [catalog, filterQuery, collapsedRepoIds, selection]);

  const runningSessionCount = useMemo(() => countRunningSessions(catalog), [catalog]);

  const activeWorktreeId = useMemo(() => {
    if (catalog.kind !== "ready" || selection === null) return null;
    for (const repo of catalog.repositories) {
      for (const worktree of repo.worktrees) {
        if (
          worktree.sessions.some((session) =>
            sessionKeyEquals(selection, { worktreeId: worktree.id, sessionId: session.id }),
          )
        ) {
          return worktree.id;
        }
      }
    }
    return null;
  }, [catalog, selection]);

  const visibleKeys = useMemo(() => {
    if (!filterResult) return [];
    if (filterResult.isFiltered) return filterResult.visibleKeys;
    return filterResult.visibleKeys.filter(
      (key) => !(key.worktreeId === activeWorktreeId && collapsedWorktreeIds.has(key.worktreeId)),
    );
  }, [filterResult, activeWorktreeId, collapsedWorktreeIds]);
  const firstVisibleKey = visibleKeys[0] ?? null;
  const focusedKeyInVisible =
    focusedToken !== null
      ? (visibleKeys.find((key) => sessionKeyToken(key) === focusedToken) ?? null)
      : null;
  const activeKeyInVisible =
    selection !== null
      ? (visibleKeys.find((key) => sessionKeyEquals(key, selection)) ?? null)
      : null;
  const tabStopKey = focusedKeyInVisible ?? activeKeyInVisible ?? firstVisibleKey;
  const tabStopToken = tabStopKey ? sessionKeyToken(tabStopKey) : null;

  const focusKey = (key: SessionKey | null) => {
    if (!key) return;
    rowRefs.current.get(sessionKeyToken(key))?.focus();
  };

  const handleFilterKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape" && filterQuery.length > 0) {
      event.preventDefault();
      event.stopPropagation();
      onFilterQueryChange("");
      return;
    }
    if (event.key === "ArrowDown" && firstVisibleKey !== null) {
      event.preventDefault();
      focusKey(firstVisibleKey);
    }
  };

  const handleRowKeyDown = (event: KeyboardEvent<HTMLButtonElement>, currentKey: SessionKey) => {
    let direction: "next" | "prev" | "first" | "last" | null = null;
    if (event.key === "ArrowDown") direction = "next";
    else if (event.key === "ArrowUp") direction = "prev";
    else if (event.key === "Home") direction = "first";
    else if (event.key === "End") direction = "last";
    if (!direction) return;
    event.preventDefault();
    focusKey(nextKeyboardSessionKey(visibleKeys, currentKey, direction));
  };

  const clearFilterAndFocus = () => {
    onFilterQueryChange("");
    localInputRef.current?.focus();
  };

  const isZeroMatches = filterResult !== null && filterResult.groups.length === 0;
  const showSections =
    showWorkspaceSections && !filterResult?.isFiltered && catalog.kind === "ready";

  return (
    <section
      data-slot="worktree-navigator"
      aria-label="Worktree navigator"
      className={cn("flex min-h-0 flex-1 flex-col bg-sidebar-worktree text-fg", className)}
    >
      {showTopUtilityBar ? (
        <div className="flex h-9 shrink-0 items-center justify-between gap-1 px-2">
          <div className="flex items-center gap-1">
            {onToggleCollapse ? (
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Toggle navigator"
                aria-expanded={navigatorExpanded}
                title={`Toggle navigator (${modKeyLabel()}+B)`}
                onClick={onToggleCollapse}
              >
                <PanelLeft />
              </Button>
            ) : null}
            <button
              type="button"
              disabled
              aria-label="Workspace overview (unavailable in preview)"
              title="Preview only"
              className="inline-flex size-7 cursor-not-allowed items-center justify-center rounded-sm text-fg-muted opacity-70"
            >
              <Compass className="size-4" aria-hidden="true" />
            </button>
          </div>
          <div className="flex items-center gap-0.5">
            {onClose ? (
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label="Close navigator"
                title="Close navigator (Esc)"
                onClick={onClose}
              >
                <X />
              </Button>
            ) : (
              <>
                <button
                  type="button"
                  disabled
                  aria-label="Back (unavailable in preview)"
                  title="Back (unavailable in preview)"
                  className="inline-flex size-7 cursor-not-allowed items-center justify-center rounded-sm text-fg-muted opacity-50"
                >
                  <ArrowLeft className="size-3.5" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  disabled
                  aria-label="Forward (unavailable in preview)"
                  title="Forward (unavailable in preview)"
                  className="inline-flex size-7 cursor-not-allowed items-center justify-center rounded-sm text-fg-muted opacity-50"
                >
                  <ArrowRight className="size-3.5" aria-hidden="true" />
                </button>
              </>
            )}
          </div>
        </div>
      ) : onClose ? (
        <header className="flex h-9 shrink-0 items-center justify-between gap-2 px-3">
          <h2 className="text-xs font-semibold text-fg">Workspaces</h2>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="Close navigator"
            title="Close navigator (Esc)"
            onClick={onClose}
          >
            <X />
          </Button>
        </header>
      ) : null}

      <div className={cn("shrink-0 px-2 pb-2", !showTopUtilityBar && !onClose && "pt-2")}>
        <div className="flex items-center gap-2 rounded-md border border-transparent bg-sidebar-search px-2.5 focus-within:border-line-input focus-within:ring-2 focus-within:ring-focus-ring focus-within:ring-inset">
          <Search className="size-3.5 shrink-0 text-fg-muted" aria-hidden="true" />
          <input
            ref={assignFilterInputRef}
            type="text"
            role="searchbox"
            aria-label="Filter worktrees and sessions"
            placeholder={searchPlaceholder}
            value={filterQuery}
            onChange={(event) => onFilterQueryChange(event.target.value)}
            onKeyDown={handleFilterKeyDown}
            className="min-w-0 flex-1 bg-transparent py-1.5 text-xs text-fg placeholder:text-fg-muted focus:outline-none"
          />
          {filterQuery.length > 0 && (
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label="Clear filter"
              title="Clear filter (Esc)"
              onClick={clearFilterAndFocus}
            >
              <X />
            </Button>
          )}
        </div>
      </div>

      {filterResult?.activeHiddenByFilter && (
        <div className="shrink-0 px-2 pb-1.5">
          <div
            role="status"
            className="flex items-center justify-between gap-2 rounded-md bg-sidebar-worktree-accent px-2.5 py-1.5 text-xs text-fg-muted"
          >
            <span className="min-w-0 truncate">Active session hidden by filter</span>
            {!isZeroMatches && (
              <Button variant="ghost" size="xs" onClick={clearFilterAndFocus}>
                Clear
              </Button>
            )}
          </div>
        </div>
      )}

      <div
        data-slot="worktree-navigator-list"
        className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto overflow-x-hidden px-2 pb-3"
      >
        {showSections && <NavigatorTopSections runningSessionCount={runningSessionCount} />}

        {catalog.kind === "loading" ? (
          <div className="flex items-center justify-center p-6 text-center">
            {showLoadingSpinner ? (
              <DelayedLoadingStatus active delayMs={loadingDelayMs} label={catalog.label} />
            ) : (
              <p className="text-xs text-fg-muted">Loading workspaces…</p>
            )}
          </div>
        ) : isZeroMatches ? (
          <div className="flex flex-col items-center justify-center gap-3 px-4 py-10 text-center">
            <p className="text-xs text-fg-muted">
              {filterResult.isFiltered
                ? "No matching worktrees or sessions"
                : "No repositories available"}
            </p>
            {filterResult.isFiltered && (
              <Button variant="outline" size="sm" onClick={clearFilterAndFocus}>
                Clear filter
              </Button>
            )}
          </div>
        ) : (
          <div className="flex flex-col gap-2">
            {filterResult?.groups.map(({ repository, worktrees }) => (
              <WorktreeGroupSection
                key={repository.id}
                repository={repository}
                worktrees={worktrees}
                hosts={catalog.hosts}
                selection={selection}
                isCollapsed={collapsedRepoIds.has(repository.id)}
                collapsedWorktreeIds={collapsedWorktreeIds}
                isCompact={isCompact}
                isFiltered={filterResult.isFiltered}
                tabStopToken={tabStopToken}
                rowRefs={rowRefs}
                onToggleRepo={onToggleRepo}
                onToggleWorktreeAgents={handleToggleWorktreeAgents}
                onSelectSession={onSelectSession}
                onFocusToken={setFocusedToken}
                onRowKeyDown={handleRowKeyDown}
              />
            ))}
          </div>
        )}
      </div>
      {footerSlot ? (
        <div className="shrink-0 border-t border-line-subtle p-2">{footerSlot}</div>
      ) : null}
    </section>
  );
}
