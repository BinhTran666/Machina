import { useState } from "react";
import { defineFixture } from "../component-fixtures/define-fixture";
import {
  createDemoCatalog,
  createLoadingCatalog,
  createPresentationCatalog,
  type RightPanelView,
  resolveSelection,
  type SessionKey,
  withHostConnection,
  type WorktreeCatalogState,
} from "../features/worktrees";
import { InteractiveWorkbenchDemo } from "./InteractiveWorkbenchDemo";
import { createInitialLayoutState, type WorkbenchLayoutState } from "./layout-model";
import { PresentationSessionPreview } from "./PresentationSessionPreview";
import { TallChatStandIn } from "./TallChatStandIn";
import { Workbench, type WorkbenchDensity } from "./Workbench";

function StaticWorkbenchStage({
  catalog: initialCatalog,
  initialSelection,
  density = "comfortable",
  initialLayout,
  heightClass = "h-[640px]",
  allowRetry = false,
  headerMode = "summary",
  defaultRightPanelView = "inspector",
  showActivityRail = true,
  showStatusBar = true,
}: {
  readonly catalog: WorktreeCatalogState;
  readonly initialSelection: SessionKey | null;
  readonly density?: WorkbenchDensity;
  readonly initialLayout?: WorkbenchLayoutState;
  readonly heightClass?: string;
  readonly allowRetry?: boolean;
  readonly headerMode?: "tabs" | "summary";
  readonly defaultRightPanelView?: RightPanelView;
  readonly showActivityRail?: boolean;
  readonly showStatusBar?: boolean;
}) {
  const [catalog, setCatalog] = useState<WorktreeCatalogState>(initialCatalog);
  const [selection, setSelection] = useState<SessionKey | null>(initialSelection);
  const [filterQuery, setFilterQuery] = useState("");
  const [collapsedRepoIds, setCollapsedRepoIds] = useState<ReadonlySet<string>>(() => new Set());

  return (
    <div className={heightClass}>
      <Workbench
        catalog={catalog}
        selection={selection}
        onSelectSession={setSelection}
        renderSession={({ worktreeId, sessionId }) => {
          const resolved = resolveSelection(catalog, { worktreeId, sessionId });
          const repoLabel =
            resolved.kind === "ready" || resolved.kind === "host-unavailable"
              ? `${resolved.repository.name} / ${resolved.worktree.name}`
              : worktreeId;
          const branch =
            resolved.kind === "ready" || resolved.kind === "host-unavailable"
              ? resolved.worktree.branch
              : undefined;
          return (
            <PresentationSessionPreview
              worktreeId={worktreeId}
              sessionId={sessionId}
              repoLabel={repoLabel}
              {...(branch ? { branch } : {})}
            />
          );
        }}
        filterQuery={filterQuery}
        onFilterQueryChange={setFilterQuery}
        collapsedRepoIds={collapsedRepoIds}
        onToggleRepo={(repoId) => {
          setCollapsedRepoIds((prev) => {
            const next = new Set(prev);
            if (next.has(repoId)) next.delete(repoId);
            else next.add(repoId);
            return next;
          });
        }}
        {...(allowRetry
          ? {
              onRetryHost: (hostId: string) => {
                setCatalog((prev) =>
                  prev.kind === "ready"
                    ? withHostConnection(prev, hostId, { kind: "connected", latencyMs: 18 })
                    : prev,
                );
              },
            }
          : {})}
        density={density}
        loadingDelayMs={0}
        headerMode={headerMode}
        defaultRightPanelView={defaultRightPanelView}
        showActivityRail={showActivityRail}
        showStatusBar={showStatusBar}
        {...(initialLayout ? { initialLayout } : {})}
      />
    </div>
  );
}

export const Interactive = defineFixture({
  width: 1200,
  render: () => (
    <div className="h-[720px] w-full overflow-hidden rounded-lg border border-line-subtle bg-canvas">
      <InteractiveWorkbenchDemo />
    </div>
  ),
});

export const Presentation = defineFixture({
  width: 1200,
  render: () => (
    <StaticWorkbenchStage
      catalog={createDemoCatalog()}
      initialSelection={{ worktreeId: "oak", sessionId: "main" }}
      heightClass="h-[720px]"
      headerMode="tabs"
      defaultRightPanelView="source-control"
    />
  ),
});

export const OrcaPresentation = defineFixture({
  width: 1300,
  render: () => (
    <StaticWorkbenchStage
      catalog={createPresentationCatalog()}
      initialSelection={{ worktreeId: "main", sessionId: "main" }}
      heightClass="h-[737px]"
      headerMode="tabs"
      defaultRightPanelView="source-control"
      initialLayout={{
        ...createInitialLayoutState(),
        navigatorWidth: 353,
        inspectorWidth: 362,
      }}
    />
  ),
});

export const OrcaPresentationChanged = defineFixture({
  width: 1300,
  render: () => (
    <StaticWorkbenchStage
      catalog={createPresentationCatalog()}
      initialSelection={{ worktreeId: "agent-task-1", sessionId: "layout" }}
      heightClass="h-[737px]"
      headerMode="tabs"
      defaultRightPanelView="source-control"
      initialLayout={{
        ...createInitialLayoutState(),
        navigatorWidth: 353,
        inspectorWidth: 362,
      }}
    />
  ),
});

export const DesktopActive = defineFixture({
  width: 1200,
  render: () => (
    <StaticWorkbenchStage
      catalog={createDemoCatalog()}
      initialSelection={{ worktreeId: "pine", sessionId: "main" }}
    />
  ),
});

export const DesktopCompact = defineFixture({
  width: 1200,
  render: () => (
    <StaticWorkbenchStage
      catalog={createDemoCatalog()}
      initialSelection={{ worktreeId: "oak", sessionId: "review" }}
      density="compact"
    />
  ),
});

export const Width720 = defineFixture({
  width: 720,
  render: () => (
    <StaticWorkbenchStage
      catalog={createDemoCatalog()}
      initialSelection={{ worktreeId: "oak", sessionId: "main" }}
      heightClass="h-[600px]"
    />
  ),
});

export const Width390 = defineFixture({
  width: 390,
  render: () => (
    <StaticWorkbenchStage
      catalog={createDemoCatalog()}
      initialSelection={{ worktreeId: "cedar", sessionId: "protocol-audit" }}
      heightClass="h-[600px]"
    />
  ),
});

export const Width320 = defineFixture({
  width: 320,
  render: () => (
    <StaticWorkbenchStage
      catalog={createDemoCatalog()}
      initialSelection={{ worktreeId: "pine", sessionId: "main" }}
      heightClass="h-[600px]"
    />
  ),
});

export const NarrowNavigatorOpen = defineFixture({
  width: 390,
  render: () => (
    <StaticWorkbenchStage
      catalog={createDemoCatalog()}
      initialSelection={{ worktreeId: "oak", sessionId: "main" }}
      initialLayout={{ ...createInitialLayoutState(), narrowNavigatorOpen: true }}
      heightClass="h-[600px]"
    />
  ),
});

export const CollapsedSidePanes = defineFixture({
  width: 1200,
  render: () => (
    <StaticWorkbenchStage
      catalog={createDemoCatalog()}
      initialSelection={{ worktreeId: "oak", sessionId: "main" }}
      initialLayout={{
        ...createInitialLayoutState(),
        navigatorCollapsed: true,
        inspectorCollapsed: true,
      }}
    />
  ),
});

export const LoadingAndEmpty = defineFixture({
  width: 1200,
  render: () => (
    <StaticWorkbenchStage
      catalog={createLoadingCatalog("Syncing worktrees from execution hosts…")}
      initialSelection={null}
    />
  ),
});

export const EmptySelection = defineFixture({
  width: 1200,
  render: () => <StaticWorkbenchStage catalog={createDemoCatalog()} initialSelection={null} />,
});

export const UnavailableHostError = defineFixture({
  width: 1200,
  render: () => {
    const base = createDemoCatalog();
    const unavailable =
      base.kind === "ready"
        ? withHostConnection(base, "host-wsl", {
            kind: "unavailable",
            reason: "WSL relay pipe closed unexpectedly.",
            lastSeenLabel: "2m ago",
          })
        : base;
    return (
      <StaticWorkbenchStage
        catalog={unavailable}
        initialSelection={{ worktreeId: "pine", sessionId: "main" }}
        allowRetry
      />
    );
  },
});

export const RecoveredHost = defineFixture({
  width: 1200,
  render: () => {
    const base = createDemoCatalog();
    const recovered =
      base.kind === "ready"
        ? withHostConnection(base, "host-wsl", {
            kind: "connected",
            latencyMs: 18,
          })
        : base;
    return (
      <StaticWorkbenchStage
        catalog={recovered}
        initialSelection={{ worktreeId: "pine", sessionId: "main" }}
      />
    );
  },
});

function BoundedChatRegressionStage() {
  const [selection, setSelection] = useState<SessionKey | null>({
    worktreeId: "oak",
    sessionId: "main",
  });
  const [filterQuery, setFilterQuery] = useState("");
  const [collapsedRepoIds, setCollapsedRepoIds] = useState<ReadonlySet<string>>(() => new Set());
  return (
    <div className="h-[640px]">
      <Workbench
        catalog={createDemoCatalog()}
        selection={selection}
        onSelectSession={setSelection}
        renderSession={({ worktreeId, sessionId }) => (
          <TallChatStandIn worktreeId={worktreeId} sessionId={sessionId} />
        )}
        filterQuery={filterQuery}
        onFilterQueryChange={setFilterQuery}
        collapsedRepoIds={collapsedRepoIds}
        onToggleRepo={(repoId) => {
          setCollapsedRepoIds((prev) => {
            const next = new Set(prev);
            if (next.has(repoId)) next.delete(repoId);
            else next.add(repoId);
            return next;
          });
        }}
        loadingDelayMs={0}
      />
    </div>
  );
}

export const BoundedChatSlotRegression = defineFixture({
  width: 1200,
  render: () => <BoundedChatRegressionStage />,
});
