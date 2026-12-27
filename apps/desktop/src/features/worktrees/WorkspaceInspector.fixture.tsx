import { useState } from "react";
import { defineFixture } from "../../component-fixtures/define-fixture";
import { createDemoCatalog, createPresentationCatalog, withHostConnection } from "./demo-catalog";
import { type ResolvedSelection, resolveSelection, type RightPanelView } from "./model";
import { SourceControlPanel } from "./SourceControlPanel";
import { WorkspaceInspector } from "./WorkspaceInspector";
import { WorkspaceRightPanel } from "./WorkspaceRightPanel";

function InspectorFrame({ resolved }: { resolved: ResolvedSelection }) {
  return (
    <div className="flex h-[640px] flex-col overflow-hidden rounded-lg border border-line-subtle bg-sidebar-standard">
      <WorkspaceInspector resolved={resolved} />
    </div>
  );
}

function SourceControlFrame({ resolved }: { resolved: ResolvedSelection }) {
  return (
    <div className="flex h-[640px] flex-col overflow-hidden rounded-lg border border-line-subtle bg-sidebar-standard">
      <SourceControlPanel resolved={resolved} />
    </div>
  );
}

function RightPanelSwitcherFrame({ resolved }: { resolved: ResolvedSelection }) {
  const [activeView, setActiveView] = useState<RightPanelView>("source-control");
  const [expanded, setExpanded] = useState(true);
  return (
    <div className="flex h-[640px] flex-col overflow-hidden rounded-lg border border-line-subtle bg-sidebar-standard">
      <WorkspaceRightPanel
        resolved={resolved}
        activeView={activeView}
        onViewChange={setActiveView}
        onToggleCollapse={() => setExpanded((prev) => !prev)}
        inspectorExpanded={expanded}
      />
    </div>
  );
}

const demoCatalog = createDemoCatalog();
const presentationCatalog = createPresentationCatalog();
const offlineWslCatalog = withHostConnection(demoCatalog, "host-wsl", {
  kind: "unavailable",
  reason: "Relay socket closed after WSL instance suspended",
  lastSeenLabel: "2m ago",
});
const offlinePresentationWslCatalog = withHostConnection(presentationCatalog, "host-wsl", {
  kind: "unavailable",
  reason: "Relay socket closed after WSL instance suspended",
  lastSeenLabel: "2m ago",
});

export const ActiveDetails = defineFixture({
  width: 300,
  render: () => (
    <InspectorFrame
      resolved={resolveSelection(demoCatalog, { worktreeId: "oak", sessionId: "main" })}
    />
  ),
});

export const UnavailableHost = defineFixture({
  width: 300,
  render: () => (
    <InspectorFrame
      resolved={resolveSelection(offlineWslCatalog, { worktreeId: "pine", sessionId: "main" })}
    />
  ),
});

export const ClearedSelection = defineFixture({
  width: 300,
  render: () => <InspectorFrame resolved={resolveSelection(demoCatalog, null)} />,
});

export const LongBranchDetails = defineFixture({
  width: 300,
  render: () => (
    <InspectorFrame
      resolved={resolveSelection(demoCatalog, { worktreeId: "cedar", sessionId: "protocol-audit" })}
    />
  ),
});

export const SourceControlClean = defineFixture({
  width: 300,
  render: () => (
    <SourceControlFrame
      resolved={resolveSelection(presentationCatalog, { worktreeId: "main", sessionId: "main" })}
    />
  ),
});

export const SourceControlChanged = defineFixture({
  width: 300,
  render: () => (
    <SourceControlFrame
      resolved={resolveSelection(presentationCatalog, {
        worktreeId: "agent-task-1",
        sessionId: "layout",
      })}
    />
  ),
});

export const SourceControlUnavailable = defineFixture({
  width: 300,
  render: () => (
    <SourceControlFrame
      resolved={resolveSelection(offlinePresentationWslCatalog, {
        worktreeId: "agent-task-2",
        sessionId: "chat",
      })}
    />
  ),
});

export const RightPanelSwitcher = defineFixture({
  width: 300,
  render: () => (
    <RightPanelSwitcherFrame
      resolved={resolveSelection(presentationCatalog, {
        worktreeId: "agent-task-1",
        sessionId: "layout",
      })}
    />
  ),
});
