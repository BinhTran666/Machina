import { DEMO_HOSTS } from "./demo-hosts";
import type { HostConnectionState, RepositoryGroup, WorktreeCatalogState } from "./model";

export { createPresentationCatalog } from "./presentation-catalog";

const DEMO_REPOSITORIES: readonly RepositoryGroup[] = [
  {
    id: "repo-core",
    name: "machina-core",
    remoteLabel: "origin/main",
    worktrees: [
      {
        id: "oak",
        repositoryId: "repo-core",
        name: "oak",
        branch: "feat/workbench-navigation",
        baseBranch: "main",
        path: "C:/src/machina/oak",
        hostId: "host-win",
        isPrimary: true,
        ahead: 2,
        behind: 0,
        changedFiles: [
          {
            path: "apps/desktop/src/workbench/Workbench.tsx",
            status: "added",
            additions: 148,
            deletions: 0,
          },
          {
            path: "apps/desktop/src/features/worktrees/model.ts",
            status: "modified",
            additions: 36,
            deletions: 12,
          },
          {
            path: "apps/desktop/src/features/worktrees/filtering.ts",
            status: "added",
            additions: 112,
            deletions: 0,
          },
          {
            path: "apps/desktop/src/features/worktrees/WorktreeNavigator.tsx",
            status: "modified",
            additions: 64,
            deletions: 18,
          },
        ],
        sessions: [
          {
            id: "main",
            title: "Build workbench shell",
            activity: "running",
            runtimeLabel: "ACP · local",
            modelLabel: "machina-pro",
            updatedLabel: "1m ago",
            shortUpdatedLabel: "1m",
            summary:
              "Implementing three-pane layout, composite worktree/session selection model, and keyboard navigation.",
          },
          {
            id: "review",
            title: "Audit theme tokens",
            activity: "needs-review",
            runtimeLabel: "ACP · local",
            modelLabel: "machina-audit",
            updatedLabel: "8m ago",
            shortUpdatedLabel: "8m",
            summary:
              "Checking high-contrast focus rings, inset scroll containment, and hairline border contrast.",
          },
        ],
      },
      {
        id: "pine",
        repositoryId: "repo-core",
        name: "pine",
        branch: "fix/wsl-relay-reconnect",
        baseBranch: "main",
        path: "/home/dev/machina/pine",
        hostId: "host-wsl",
        ahead: 1,
        behind: 1,
        changedFiles: [
          {
            path: "crates/machina-wsl-relay/src/session.rs",
            status: "modified",
            additions: 29,
            deletions: 11,
          },
          {
            path: "crates/machina-wsl-relay/src/handshake.rs",
            status: "modified",
            additions: 14,
            deletions: 5,
          },
          {
            path: "crates/machina-platform/src/wsl_bridge.rs",
            status: "modified",
            additions: 8,
            deletions: 3,
          },
        ],
        sessions: [
          {
            id: "main",
            title: "Stabilize relay reconnect",
            activity: "waiting",
            runtimeLabel: "ACP · WSL",
            modelLabel: "machina-pro",
            updatedLabel: "3m ago",
            shortUpdatedLabel: "3m",
            summary:
              "Waiting on handshake timeout check after WSL relay restart and sequence recovery.",
          },
          {
            id: "triage",
            title: "Inspect relay frame logs",
            activity: "idle",
            runtimeLabel: "ACP · WSL",
            modelLabel: "machina-fast",
            updatedLabel: "14m ago",
            shortUpdatedLabel: "14m",
            summary: "Audited frame sequence ordering across reconnecting stdio relay pipes.",
          },
        ],
      },
    ],
  },
  {
    id: "repo-protocol",
    name: "machina-protocol",
    remoteLabel: "origin/main",
    worktrees: [
      {
        id: "cedar",
        repositoryId: "repo-protocol",
        name: "cedar",
        branch:
          "feature/acp-session-reconnect-with-exponential-backoff-and-wsl-relay-handshake-diagnostics-v2",
        baseBranch: "main",
        path: "/Users/dev/machina/cedar",
        hostId: "host-mac",
        ahead: 3,
        behind: 0,
        changedFiles: [
          {
            path: "crates/machina-ipc-protocol/src/reconnect.rs",
            status: "added",
            additions: 94,
            deletions: 0,
          },
          {
            path: "crates/machina-acp-runtime/src/transport.rs",
            status: "modified",
            additions: 41,
            deletions: 19,
          },
        ],
        sessions: [
          {
            id: "protocol-audit",
            title: "Verify reconnect schema",
            activity: "idle",
            runtimeLabel: "ACP · macOS",
            modelLabel: "machina-audit",
            updatedLabel: "22m ago",
            shortUpdatedLabel: "22m",
            summary:
              "Checking backward compatibility against compatibility fixture v1 for reconnect envelopes.",
          },
        ],
      },
      {
        id: "birch",
        repositoryId: "repo-protocol",
        name: "birch",
        branch: "chore/ipc-compat-v1",
        baseBranch: "main",
        path: "/srv/machina/birch",
        hostId: "host-linux",
        ahead: 0,
        behind: 2,
        changedFiles: [],
        sessions: [
          {
            id: "verify",
            title: "Re-run compatibility suite",
            activity: "error",
            runtimeLabel: "ACP · Linux",
            modelLabel: "machina-fast",
            updatedLabel: "5m ago",
            shortUpdatedLabel: "5m",
            summary:
              "Test envelope fixture reported an unexpected protocol field version mismatch.",
          },
        ],
      },
    ],
  },
  {
    id: "repo-docs",
    name: "machina-docs",
    remoteLabel: "origin/main",
    worktrees: [],
  },
];

export function createDemoCatalog(): WorktreeCatalogState {
  return { kind: "ready", hosts: DEMO_HOSTS, repositories: DEMO_REPOSITORIES };
}

export function createLoadingCatalog(label = "Loading worktrees…"): WorktreeCatalogState {
  return { kind: "loading", label };
}

export function withHostConnection(
  catalog: WorktreeCatalogState,
  hostId: string,
  connection: HostConnectionState,
): WorktreeCatalogState {
  if (catalog.kind !== "ready") return catalog;
  const host = catalog.hosts[hostId];
  if (!host) return catalog;
  return { ...catalog, hosts: { ...catalog.hosts, [hostId]: { ...host, connection } } };
}

export function withoutWorktree(
  catalog: WorktreeCatalogState,
  worktreeId: string,
): WorktreeCatalogState {
  if (catalog.kind !== "ready") return catalog;
  return {
    ...catalog,
    repositories: catalog.repositories.map((repository) => ({
      ...repository,
      worktrees: repository.worktrees.filter((worktree) => worktree.id !== worktreeId),
    })),
  };
}
