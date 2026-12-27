import { useState } from "react";
import { defineFixture } from "../component-fixtures/define-fixture";
import {
  createDemoCatalog,
  createPresentationCatalog,
  resolveSelection,
  type SessionKey,
  withHostConnection,
} from "../features/worktrees";
import { SessionTabStrip } from "./SessionTabStrip";

const noop = () => {};

function TabStripStage({
  initialKey,
  presentation = true,
  unavailable = false,
  showSideToggles = false,
}: {
  readonly initialKey: SessionKey;
  readonly presentation?: boolean;
  readonly unavailable?: boolean;
  readonly showSideToggles?: boolean;
}) {
  const [selection, setSelection] = useState<SessionKey>(initialKey);
  const baseCatalog = presentation ? createPresentationCatalog() : createDemoCatalog();
  const catalog = unavailable
    ? withHostConnection(baseCatalog, "host-wsl", {
        kind: "unavailable",
        reason: "Simulated WSL relay disconnect.",
        lastSeenLabel: "2m ago",
      })
    : baseCatalog;
  const resolved = resolveSelection(catalog, selection);

  return (
    <div className="overflow-hidden rounded-lg border border-line-subtle bg-chat-canvas text-fg">
      <SessionTabStrip
        resolved={resolved}
        onSelectSession={setSelection}
        showNavigatorToggle={showSideToggles}
        navigatorExpanded={!showSideToggles}
        onToggleNavigator={noop}
        showInspectorToggle={showSideToggles}
        inspectorExpanded={!showSideToggles}
        onToggleInspector={noop}
      />
    </div>
  );
}

export const ActiveMultiTab = defineFixture({
  width: 640,
  render: () => <TabStripStage initialKey={{ worktreeId: "main", sessionId: "main" }} />,
});

export const UnavailableHost = defineFixture({
  width: 640,
  render: () => (
    <TabStripStage
      initialKey={{ worktreeId: "pine", sessionId: "main" }}
      presentation={false}
      unavailable
    />
  ),
});

export const CollapsedSideToggles = defineFixture({
  width: 640,
  render: () => (
    <TabStripStage initialKey={{ worktreeId: "main", sessionId: "token-review" }} showSideToggles />
  ),
});

export const Narrow = defineFixture({
  width: 320,
  render: () => (
    <TabStripStage initialKey={{ worktreeId: "main", sessionId: "main" }} showSideToggles />
  ),
});
