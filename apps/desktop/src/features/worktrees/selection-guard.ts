import {
  type RepositoryGroup,
  resolveSelection,
  type SessionKey,
  sessionKeyEquals,
  type WorktreeCatalogState,
} from "./model";

export type SelectionRequestGuard = {
  begin(key: SessionKey | null): number;
  canCommit(token: number, key: SessionKey): boolean;
  currentGeneration(): number;
};

export function createSelectionRequestGuard(): SelectionRequestGuard {
  let generation = 0;
  let latestKey: SessionKey | null = null;

  return {
    begin(key: SessionKey | null): number {
      generation += 1;
      latestKey = key;
      return generation;
    },
    canCommit(token: number, key: SessionKey): boolean {
      return token === generation && latestKey !== null && sessionKeyEquals(latestKey, key);
    },
    currentGeneration(): number {
      return generation;
    },
  };
}

export function reconcileSelectionAfterCatalogChange(
  catalog: WorktreeCatalogState,
  selection: SessionKey | null,
): SessionKey | null {
  if (catalog.kind === "loading") return selection;
  if (selection === null) return null;
  if (resolveSelection(catalog, selection).kind === "none") return null;
  return selection;
}

export function reorderRepositories(
  repositories: readonly RepositoryGroup[],
  mode: "default" | "reverse",
): readonly RepositoryGroup[] {
  if (mode === "default") return repositories;
  return [...repositories].reverse().map((repository) => ({
    ...repository,
    worktrees: [...repository.worktrees].reverse().map((worktree) => ({
      ...worktree,
      sessions: [...worktree.sessions].reverse(),
    })),
  }));
}
