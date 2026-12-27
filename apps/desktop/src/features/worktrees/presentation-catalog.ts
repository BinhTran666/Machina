import { DEMO_HOSTS } from "./demo-hosts";
import type { RepositoryGroup, WorktreeCatalogState } from "./model";

const PRESENTATION_REPOSITORIES: readonly RepositoryGroup[] = [
  {
    id: "repo-machina",
    name: "machina-core",
    remoteLabel: "origin/main",
    worktrees: [
      {
        id: "main",
        repositoryId: "repo-machina",
        name: "main",
        branch: "main",
        baseBranch: "main",
        path: "C:/src/machina/main",
        hostId: "host-win",
        isPrimary: true,
        ahead: 0,
        behind: 0,
        changedFiles: [],
        sessions: [
          {
            id: "shell-audit",
            title: "Align desktop workbench frame",
            activity: "idle",
            runtimeLabel: "ACP · local",
            modelLabel: "machina-fast",
            updatedLabel: "7h ago",
            shortUpdatedLabel: "7h",
            summary:
              "Verified chrome proportions, divider weights, and pane border alignment across dark theme.",
          },
          {
            id: "token-review",
            title: "Verify dark theme surface tokens",
            activity: "needs-review",
            runtimeLabel: "ACP · local",
            modelLabel: "machina-pro",
            updatedLabel: "7h ago",
            shortUpdatedLabel: "7h",
            summary:
              "Audited foreground contrast across sidebar worktree cards, active session rows, and tabs.",
          },
          {
            id: "main",
            title: "Review pane sizing and scroll bounds",
            activity: "running",
            runtimeLabel: "ACP · local",
            modelLabel: "machina-pro",
            updatedLabel: "36m ago",
            shortUpdatedLabel: "36m",
            summary:
              "Checking independent vertical scroll containment and narrow viewport drawer fallback.",
          },
        ],
      },
      {
        id: "agent-task-1",
        repositoryId: "repo-machina",
        name: "agent-task-1",
        branch: "agent-task-1",
        baseBranch: "main",
        path: "C:/src/machina/agent-task-1",
        hostId: "host-win",
        ahead: 2,
        behind: 0,
        changedFiles: [
          {
            path: "apps/desktop/src/features/worktrees/WorktreeNavigator.tsx",
            status: "modified",
            additions: 52,
            deletions: 19,
          },
          {
            path: "apps/desktop/src/features/worktrees/SourceControlPanel.tsx",
            status: "added",
            additions: 174,
            deletions: 0,
          },
          {
            path: "apps/desktop/src/features/worktrees/WorkspaceRightPanel.tsx",
            status: "added",
            additions: 96,
            deletions: 0,
          },
        ],
        sessions: [
          {
            id: "layout",
            title: "Build workbench shell and navigation",
            activity: "running",
            runtimeLabel: "ACP · local",
            modelLabel: "machina-pro",
            updatedLabel: "just now",
            shortUpdatedLabel: "now",
            summary:
              "Aligning navigator rows, source control view, and tabbed right-hand panel chrome.",
          },
        ],
      },
      {
        id: "agent-task-2",
        repositoryId: "repo-machina",
        name: "agent-task-2",
        branch: "agent-task-2",
        baseBranch: "main",
        path: "/home/dev/machina/agent-task-2",
        hostId: "host-wsl",
        ahead: 1,
        behind: 0,
        changedFiles: [
          {
            path: "apps/desktop/src/features/chat/TranscriptView.tsx",
            status: "added",
            additions: 142,
            deletions: 0,
          },
          {
            path: "apps/desktop/src/features/chat/ComposerBar.tsx",
            status: "modified",
            additions: 28,
            deletions: 11,
          },
        ],
        sessions: [
          {
            id: "chat",
            title: "Implement conversation transcript UI",
            activity: "idle",
            runtimeLabel: "ACP · WSL",
            modelLabel: "machina-pro",
            updatedLabel: "6h ago",
            shortUpdatedLabel: "6h",
            summary:
              "Rendered message timeline spacing, tool call disclosures, and composer focus rings.",
          },
        ],
      },
      {
        id: "chore-deps",
        repositoryId: "repo-machina",
        name: "chore-deps",
        branch: "chore/group-dependency-updates-with-weekly-lockfile-audit",
        baseBranch: "main",
        path: "/srv/machina/chore-deps",
        hostId: "host-linux",
        ahead: 0,
        behind: 1,
        changedFiles: [],
        sessions: [
          {
            id: "deps",
            title: "Group weekly dependency updates",
            activity: "idle",
            runtimeLabel: "ACP · Linux",
            modelLabel: "machina-fast",
            updatedLabel: "3d ago",
            shortUpdatedLabel: "3d",
            summary: "Batched minor frontend and Rust tooling updates under a single weekly check.",
          },
        ],
      },
    ],
  },
  {
    id: "repo-studio",
    name: "machina-studio",
    remoteLabel: "origin/main",
    worktrees: [
      {
        id: "studio-main",
        repositoryId: "repo-studio",
        name: "main",
        branch: "main",
        baseBranch: "main",
        path: "/Users/dev/machina-studio/main",
        hostId: "host-mac",
        isPrimary: true,
        ahead: 0,
        behind: 0,
        changedFiles: [],
        sessions: [
          {
            id: "e2e",
            title: "End-to-end fixture check",
            activity: "running",
            runtimeLabel: "ACP · macOS",
            modelLabel: "machina-pro",
            updatedLabel: "7h ago",
            shortUpdatedLabel: "7h",
            summary: "Capturing headless fixture checks for layout bounds and keyboard navigation.",
          },
        ],
      },
    ],
  },
];

export function createPresentationCatalog(): WorktreeCatalogState {
  return {
    kind: "ready",
    hosts: DEMO_HOSTS,
    repositories: PRESENTATION_REPOSITORIES,
  };
}
