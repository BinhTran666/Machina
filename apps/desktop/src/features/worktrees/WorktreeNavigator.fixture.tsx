import { useState } from "react";
import { defineFixture } from "../../component-fixtures/define-fixture";
import {
  createDemoCatalog,
  createLoadingCatalog,
  createPresentationCatalog,
  withHostConnection,
} from "./demo-catalog";
import type { SessionKey, WorktreeCatalogState } from "./model";
import { WorktreeNavigator } from "./WorktreeNavigator";

function NavigatorFrame({
  catalog,
  initialSelection,
  initialQuery = "",
  density = "compact",
  loadingDelayMs = 200,
  showToggleCollapse = false,
}: {
  catalog: WorktreeCatalogState;
  initialSelection: SessionKey | null;
  initialQuery?: string;
  density?: "compact" | "comfortable";
  loadingDelayMs?: number;
  showToggleCollapse?: boolean;
}) {
  const [selection, setSelection] = useState<SessionKey | null>(initialSelection);
  const [filterQuery, setFilterQuery] = useState(initialQuery);
  const [collapsedRepoIds, setCollapsedRepoIds] = useState<ReadonlySet<string>>(new Set());
  const [expanded, setExpanded] = useState(true);

  const handleToggleRepo = (repoId: string) => {
    setCollapsedRepoIds((prev) => {
      const next = new Set(prev);
      if (next.has(repoId)) {
        next.delete(repoId);
      } else {
        next.add(repoId);
      }
      return next;
    });
  };

  return (
    <div className="flex h-[640px] flex-col overflow-hidden rounded-lg border border-line-subtle bg-sidebar-worktree">
      <WorktreeNavigator
        catalog={catalog}
        selection={selection}
        filterQuery={filterQuery}
        onFilterQueryChange={setFilterQuery}
        onSelectSession={setSelection}
        collapsedRepoIds={collapsedRepoIds}
        onToggleRepo={handleToggleRepo}
        density={density}
        loadingDelayMs={loadingDelayMs}
        {...(showToggleCollapse ? { onToggleCollapse: () => setExpanded((prev) => !prev) } : {})}
        navigatorExpanded={expanded}
      />
    </div>
  );
}

const offlineHostCatalog = withHostConnection(
  withHostConnection(createDemoCatalog(), "host-wsl", {
    kind: "unavailable",
    reason: "Relay socket closed after WSL instance suspended",
    lastSeenLabel: "2m ago",
  }),
  "host-mac",
  {
    kind: "reconnecting",
    attempt: 2,
  },
);

export const DesktopDefault = defineFixture({
  width: 300,
  render: () => (
    <NavigatorFrame
      catalog={createDemoCatalog()}
      initialSelection={{ worktreeId: "oak", sessionId: "main" }}
    />
  ),
});

export const CompactDensity = defineFixture({
  width: 300,
  render: () => (
    <NavigatorFrame
      catalog={createDemoCatalog()}
      initialSelection={{ worktreeId: "pine", sessionId: "main" }}
      density="compact"
    />
  ),
});

export const ComfortableDensity = defineFixture({
  width: 300,
  render: () => (
    <NavigatorFrame
      catalog={createDemoCatalog()}
      initialSelection={{ worktreeId: "oak", sessionId: "review" }}
      density="comfortable"
    />
  ),
});

export const FilteredZeroMatches = defineFixture({
  width: 300,
  render: () => (
    <NavigatorFrame
      catalog={createDemoCatalog()}
      initialSelection={{ worktreeId: "oak", sessionId: "main" }}
      initialQuery="no-such-branch"
    />
  ),
});

export const LongBranchAndHostOffline = defineFixture({
  width: 300,
  render: () => (
    <NavigatorFrame
      catalog={offlineHostCatalog}
      initialSelection={{ worktreeId: "cedar", sessionId: "protocol-audit" }}
    />
  ),
});

export const LoadingState = defineFixture({
  width: 300,
  render: () => (
    <NavigatorFrame
      catalog={createLoadingCatalog("Loading worktrees…")}
      initialSelection={null}
      loadingDelayMs={0}
    />
  ),
});

export const KeyboardFocused = defineFixture({
  width: 300,
  render: () => (
    <NavigatorFrame
      catalog={createDemoCatalog()}
      initialSelection={{ worktreeId: "oak", sessionId: "main" }}
    />
  ),
  interact: (frame) => {
    frame
      .querySelector<HTMLButtonElement>('[data-worktree-id="pine"][data-session-id="main"]')
      ?.focus();
  },
});

export const OrcaPresentation = defineFixture({
  width: 340,
  render: () => (
    <NavigatorFrame
      catalog={createPresentationCatalog()}
      initialSelection={{ worktreeId: "main", sessionId: "main" }}
      showToggleCollapse
    />
  ),
});
