import { type ReactNode, useEffect, useRef, useState } from "react";
import { cn } from "../design-system/cn";
import {
  type RightPanelView,
  resolveSelection,
  type SessionKey,
  WorkspaceRightPanel,
  type WorktreeCatalogState,
  WorktreeNavigator,
} from "../features/worktrees";
import { ActivityRail } from "./ActivityRail";
import {
  ACTIVITY_RAIL_WIDTH,
  closeTransientOverlays,
  createInitialLayoutState,
  INSPECTOR_DEFAULT,
  INSPECTOR_MIN,
  NAVIGATOR_DEFAULT,
  NAVIGATOR_MIN,
  resizeInspectorBy,
  resizeNavigatorBy,
  resolveEffectivePaneWidths,
  resolveViewportTier,
  toggleInspectorPane,
  toggleNavigatorPane,
  WIDE_BREAKPOINT,
  type WorkbenchLayoutState,
} from "./layout-model";
import { PaneResizeHandle } from "./PaneResizeHandle";
import { SessionTabStrip } from "./SessionTabStrip";
import { useWorkbenchShortcuts } from "./useWorkbenchShortcuts";
import { WorkbenchStatusBar } from "./WorkbenchStatusBar";
import {
  CenterEmptyState,
  CenterLoadingState,
  CenterUnavailableState,
  OverlayDrawer,
} from "./WorkbenchStatusViews";
import { WorkspaceHeader } from "./WorkspaceHeader";

export type SessionContext = {
  readonly worktreeId: string;
  readonly sessionId: string;
};

export type WorkbenchDensity = "compact" | "comfortable";

export type WorkbenchProps = {
  catalog: WorktreeCatalogState;
  selection: SessionKey | null;
  onSelectSession: (key: SessionKey) => void;
  renderSession: (context: SessionContext) => ReactNode;
  filterQuery: string;
  onFilterQueryChange: (next: string) => void;
  collapsedRepoIds: ReadonlySet<string>;
  onToggleRepo: (repoId: string) => void;
  onRetryHost?: (hostId: string) => void;
  onNewSession?: () => void;
  emptyState?: ReactNode;
  navigatorFooter?: ReactNode | ((controls: { readonly closeOverlays: () => void }) => ReactNode);
  density?: WorkbenchDensity;
  demoLabel?: string | null;
  loadingDelayMs?: number;
  initialLayout?: WorkbenchLayoutState;
  headerMode?: "tabs" | "summary";
  defaultRightPanelView?: RightPanelView;
  showActivityRail?: boolean;
  showStatusBar?: boolean;
  className?: string;
};

export function Workbench({
  catalog,
  selection,
  onSelectSession,
  renderSession,
  filterQuery,
  onFilterQueryChange,
  collapsedRepoIds,
  onToggleRepo,
  onRetryHost,
  onNewSession,
  emptyState,
  navigatorFooter,
  density = "comfortable",
  demoLabel = "Demo",
  loadingDelayMs = 200,
  initialLayout,
  headerMode = "summary",
  defaultRightPanelView = "inspector",
  showActivityRail = true,
  showStatusBar = true,
  className,
}: WorkbenchProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const filterInputRef = useRef<HTMLInputElement>(null);
  const pendingFilterFocusRef = useRef(false);
  const [containerWidth, setContainerWidth] = useState(WIDE_BREAKPOINT + 240);
  const [layout, setLayout] = useState<WorkbenchLayoutState>(
    () => initialLayout ?? createInitialLayoutState(),
  );
  const [rightPanelView, setRightPanelView] = useState<RightPanelView>(defaultRightPanelView);

  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const measure = () => {
      const next = Math.round(el.clientWidth);
      if (next > 0) setContainerWidth(next);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const tier = resolveViewportTier(containerWidth);
  const resolved = resolveSelection(catalog, selection);
  const isNarrow = tier === "narrow";
  const isWide = tier === "wide";
  const isTabsMode = headerMode === "tabs";
  const showRail = showActivityRail && !isNarrow;
  const showDockedNavigator = !isNarrow && !layout.navigatorCollapsed;
  const showDockedInspector = isWide && !layout.inspectorCollapsed;
  const showOverlayNavigator = isNarrow && layout.narrowNavigatorOpen;
  const showOverlayInspector = !isWide && layout.overlayInspectorOpen;
  const navigatorExpanded = isNarrow ? layout.narrowNavigatorOpen : !layout.navigatorCollapsed;
  const inspectorExpanded = isWide ? !layout.inspectorCollapsed : layout.overlayInspectorOpen;
  const chromeWidth =
    (showRail ? ACTIVITY_RAIL_WIDTH : 0) +
    (showDockedNavigator ? 1 : 0) +
    (showDockedInspector ? 1 : 0);
  const effective = resolveEffectivePaneWidths(layout, containerWidth, chromeWidth);

  useEffect(() => {
    if (!pendingFilterFocusRef.current || (!showDockedNavigator && !showOverlayNavigator)) return;
    pendingFilterFocusRef.current = false;
    filterInputRef.current?.focus();
  }, [showDockedNavigator, showOverlayNavigator]);

  useWorkbenchShortcuts({
    rootRef,
    filterInputRef,
    pendingFilterFocusRef,
    tier,
    layout,
    setLayout,
  });

  const handleToggleNavigator = () => setLayout((prev) => toggleNavigatorPane(prev, tier));
  const handleToggleInspector = () => setLayout((prev) => toggleInspectorPane(prev, tier));
  const closeOverlays = () => setLayout((prev) => closeTransientOverlays(prev));
  const handleSelectSession = (key: SessionKey) => {
    onSelectSession(key);
    if (isNarrow && layout.narrowNavigatorOpen) setLayout((prev) => closeTransientOverlays(prev));
  };

  const applyPaneResize = (edge: "navigator" | "inspector", targetWidth: number) =>
    setLayout((prev) => {
      const current = resolveEffectivePaneWidths(prev, containerWidth, chromeWidth);
      return edge === "navigator"
        ? resizeNavigatorBy(prev, targetWidth - current.navigatorWidth, containerWidth, chromeWidth)
        : resizeInspectorBy(
            prev,
            targetWidth - current.inspectorWidth,
            containerWidth,
            chromeWidth,
          );
    });

  const renderNavigator = (onClose?: () => void) => (
    <WorktreeNavigator
      catalog={catalog}
      selection={selection}
      filterQuery={filterQuery}
      onFilterQueryChange={onFilterQueryChange}
      onSelectSession={handleSelectSession}
      collapsedRepoIds={collapsedRepoIds}
      onToggleRepo={onToggleRepo}
      filterInputRef={filterInputRef}
      density={density}
      demoLabel={demoLabel}
      loadingDelayMs={loadingDelayMs}
      showLoadingSpinner={false}
      showWorkspaceSections={isTabsMode}
      showTopUtilityBar={isTabsMode && !onClose}
      footerSlot={
        typeof navigatorFooter === "function" ? navigatorFooter({ closeOverlays }) : navigatorFooter
      }
      {...(isTabsMode && !onClose
        ? {
            onToggleCollapse: handleToggleNavigator,
            navigatorExpanded,
            searchPlaceholder: "Search",
          }
        : {})}
      {...(onClose ? { onClose } : {})}
    />
  );

  const renderRightPanel = (onClose?: () => void) => (
    <WorkspaceRightPanel
      resolved={resolved}
      activeView={rightPanelView}
      onViewChange={setRightPanelView}
      density={density}
      loadingDelayMs={loadingDelayMs}
      showLoadingSpinner={false}
      {...(isTabsMode && !onClose
        ? { onToggleCollapse: handleToggleInspector, inspectorExpanded }
        : {})}
      {...(onClose ? { onClose } : {})}
    />
  );

  return (
    <div
      ref={rootRef}
      data-slot="workbench-root"
      data-density={density}
      data-viewport-tier={tier}
      className={cn(
        "flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden rounded-lg border border-line-subtle bg-sidebar-worktree text-fg",
        className,
      )}
    >
      <div className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden">
        {showRail ? <ActivityRail topUtilitySpacer={isTabsMode} /> : null}

        {showDockedNavigator ? (
          <aside
            aria-label="Worktree navigator"
            data-slot="workbench-navigator-pane"
            style={{ width: effective.navigatorWidth }}
            className="flex min-h-0 shrink-0 flex-col overflow-hidden bg-sidebar-worktree"
          >
            {renderNavigator()}
          </aside>
        ) : null}

        {showDockedNavigator ? (
          <PaneResizeHandle
            label="Resize navigator pane"
            edge="left"
            value={effective.navigatorWidth}
            min={NAVIGATOR_MIN}
            max={effective.maxNavigatorWidth}
            defaultValue={NAVIGATOR_DEFAULT}
            onResizeTo={(nextWidth) => applyPaneResize("navigator", nextWidth)}
            onResizeBy={(deltaPx) =>
              setLayout((prev) => resizeNavigatorBy(prev, deltaPx, containerWidth, chromeWidth))
            }
            onReset={() => applyPaneResize("navigator", NAVIGATOR_DEFAULT)}
          />
        ) : null}

        <section
          aria-label="Active workspace session"
          data-slot="workbench-center-pane"
          className={cn(
            "flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden",
            isTabsMode ? "bg-chat-canvas" : "bg-canvas",
            showDockedNavigator ? "border-l border-line-subtle" : undefined,
          )}
        >
          {isTabsMode ? (
            <SessionTabStrip
              resolved={resolved}
              onSelectSession={handleSelectSession}
              onNewSession={onNewSession}
              showNavigatorToggle={!showDockedNavigator}
              navigatorExpanded={navigatorExpanded}
              onToggleNavigator={handleToggleNavigator}
              showInspectorToggle={!showDockedInspector}
              inspectorExpanded={inspectorExpanded}
              onToggleInspector={handleToggleInspector}
            />
          ) : (
            <WorkspaceHeader
              resolved={resolved}
              viewportTier={tier}
              navigatorExpanded={navigatorExpanded}
              inspectorExpanded={inspectorExpanded}
              onToggleNavigator={handleToggleNavigator}
              onToggleInspector={handleToggleInspector}
              demoLabel={demoLabel}
            />
          )}

          {resolved.kind === "ready" ? (
            <div
              data-slot="workbench-session-slot"
              className="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
            >
              {renderSession({
                worktreeId: resolved.key.worktreeId,
                sessionId: resolved.key.sessionId,
              })}
            </div>
          ) : (
            <div
              data-slot="workbench-center-scroll"
              className="min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden"
            >
              {resolved.kind === "host-unavailable" ? (
                <CenterUnavailableState
                  hostLabel={resolved.host.label}
                  hostDetail={resolved.host.detail}
                  reason={
                    resolved.host.connection.kind === "unavailable"
                      ? resolved.host.connection.reason
                      : "Attempting to re-establish host transport."
                  }
                  lastSeenLabel={
                    resolved.host.connection.kind === "unavailable"
                      ? resolved.host.connection.lastSeenLabel
                      : "Reconnecting now"
                  }
                  reconnecting={resolved.host.connection.kind === "reconnecting"}
                  onRetry={onRetryHost ? () => onRetryHost(resolved.host.id) : undefined}
                />
              ) : null}
              {resolved.kind === "loading" ? (
                <CenterLoadingState label={resolved.label} delayMs={loadingDelayMs} />
              ) : null}
              {resolved.kind === "none" ? (emptyState ?? <CenterEmptyState />) : null}
            </div>
          )}
        </section>

        {showDockedInspector ? (
          <PaneResizeHandle
            label="Resize inspector pane"
            edge="right"
            value={effective.inspectorWidth}
            min={INSPECTOR_MIN}
            max={effective.maxInspectorWidth}
            defaultValue={INSPECTOR_DEFAULT}
            onResizeTo={(nextWidth) => applyPaneResize("inspector", nextWidth)}
            onResizeBy={(deltaPx) =>
              setLayout((prev) => resizeInspectorBy(prev, deltaPx, containerWidth, chromeWidth))
            }
            onReset={() => applyPaneResize("inspector", INSPECTOR_DEFAULT)}
          />
        ) : null}

        {showDockedInspector ? (
          <aside
            aria-label="Workspace details inspector"
            data-slot="workbench-inspector-pane"
            style={{ width: effective.inspectorWidth }}
            className="flex min-h-0 shrink-0 flex-col overflow-hidden border-l border-line-subtle bg-sidebar-standard"
          >
            {renderRightPanel()}
          </aside>
        ) : null}

        {showOverlayNavigator || showOverlayInspector ? (
          <button
            type="button"
            tabIndex={-1}
            aria-label="Close overlay panel"
            onClick={closeOverlays}
            style={{ backgroundColor: "color-mix(in srgb, var(--canvas) 75%, transparent)" }}
            className="absolute inset-0 z-10 cursor-pointer border-0 p-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-inset"
          />
        ) : null}

        {showOverlayNavigator ? (
          <OverlayDrawer
            side="left"
            ariaLabel="Worktree navigator overlay"
            dataSlot="workbench-navigator-overlay"
          >
            {renderNavigator(closeOverlays)}
          </OverlayDrawer>
        ) : null}

        {showOverlayInspector ? (
          <OverlayDrawer
            side="right"
            ariaLabel="Workspace inspector overlay"
            dataSlot="workbench-inspector-overlay"
          >
            {renderRightPanel(closeOverlays)}
          </OverlayDrawer>
        ) : null}
      </div>

      {showStatusBar ? <WorkbenchStatusBar resolved={resolved} demoLabel={demoLabel} /> : null}
    </div>
  );
}
