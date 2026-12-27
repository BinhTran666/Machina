import { defineFixture } from "../component-fixtures/define-fixture";
import type { ResolvedSelection } from "../features/worktrees";
import { WorkspaceHeader } from "./WorkspaceHeader";

const noop = () => {};

const READY_WINDOWS_SELECTION: ResolvedSelection = {
  kind: "ready",
  key: { worktreeId: "oak", sessionId: "main" },
  repository: {
    id: "repo-core",
    name: "machina-core",
    remoteLabel: "origin/main",
    worktrees: [],
  },
  worktree: {
    id: "oak",
    repositoryId: "repo-core",
    name: "oak",
    branch: "feat/workbench-navigation",
    baseBranch: "main",
    path: "C:/src/machina-oak",
    hostId: "host-win",
    ahead: 2,
    behind: 0,
    changedFiles: [],
    sessions: [],
  },
  session: {
    id: "main",
    title: "Build workbench shell",
    activity: "running",
    runtimeLabel: "ACP · local",
    updatedLabel: "1m ago",
    summary: "Implementing pane layout and selection model.",
  },
  host: {
    id: "host-win",
    label: "Windows 11 (Native)",
    shortLabel: "Windows",
    kind: "windows",
    detail: "x64 · Native shell",
    connection: { kind: "connected", latencyMs: 12 },
  },
};

const UNAVAILABLE_WSL_SELECTION: ResolvedSelection = {
  kind: "host-unavailable",
  key: { worktreeId: "pine", sessionId: "main" },
  repository: {
    id: "repo-core",
    name: "machina-core",
    remoteLabel: "origin/main",
    worktrees: [],
  },
  worktree: {
    id: "pine",
    repositoryId: "repo-core",
    name: "pine",
    branch: "fix/wsl-relay-reconnect",
    baseBranch: "main",
    path: "/home/dev/machina-pine",
    hostId: "host-wsl",
    ahead: 1,
    behind: 1,
    changedFiles: [],
    sessions: [],
  },
  session: {
    id: "main",
    title: "Stabilize relay reconnect",
    activity: "waiting",
    runtimeLabel: "ACP · WSL",
    updatedLabel: "3m ago",
    summary: "Waiting on handshake timeout check.",
  },
  host: {
    id: "host-wsl",
    label: "WSL2 · Ubuntu 24.04",
    shortLabel: "WSL · Ubuntu",
    kind: "wsl",
    detail: "Relay v1 · /home/dev",
    connection: {
      kind: "unavailable",
      reason: "Relay socket closed unexpectedly",
      lastSeenLabel: "2m ago",
    },
  },
};

export const Wide = defineFixture({
  width: 720,
  render: () => (
    <div className="overflow-hidden rounded-lg border border-line-subtle bg-canvas">
      <WorkspaceHeader
        resolved={READY_WINDOWS_SELECTION}
        viewportTier="wide"
        navigatorExpanded
        inspectorExpanded
        demoLabel="Demo"
        onToggleNavigator={noop}
        onToggleInspector={noop}
      />
    </div>
  ),
});

export const Medium = defineFixture({
  width: 390,
  render: () => (
    <div className="overflow-hidden rounded-lg border border-line-subtle bg-canvas">
      <WorkspaceHeader
        resolved={READY_WINDOWS_SELECTION}
        viewportTier="medium"
        navigatorExpanded={false}
        inspectorExpanded={false}
        demoLabel="Demo"
        onToggleNavigator={noop}
        onToggleInspector={noop}
      />
    </div>
  ),
});

export const Narrow = defineFixture({
  width: 320,
  render: () => (
    <div className="overflow-hidden rounded-lg border border-line-subtle bg-canvas">
      <WorkspaceHeader
        resolved={READY_WINDOWS_SELECTION}
        viewportTier="narrow"
        navigatorExpanded={false}
        inspectorExpanded={false}
        demoLabel="Demo"
        onToggleNavigator={noop}
        onToggleInspector={noop}
      />
    </div>
  ),
});

export const UnavailableHost = defineFixture({
  width: 720,
  render: () => (
    <div className="overflow-hidden rounded-lg border border-line-subtle bg-canvas">
      <WorkspaceHeader
        resolved={UNAVAILABLE_WSL_SELECTION}
        viewportTier="wide"
        navigatorExpanded
        inspectorExpanded
        demoLabel="Demo"
        onToggleNavigator={noop}
        onToggleInspector={noop}
      />
    </div>
  ),
});
