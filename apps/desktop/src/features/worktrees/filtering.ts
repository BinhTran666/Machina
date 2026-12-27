import {
  type RepositoryGroup,
  type SessionKey,
  sessionKeyEquals,
  type WorktreeRecord,
} from "./model";

export type FilteredRepositoryGroup = {
  readonly repository: RepositoryGroup;
  readonly worktrees: readonly WorktreeRecord[];
};

export type FilterResult = {
  readonly groups: readonly FilteredRepositoryGroup[];
  readonly visibleKeys: readonly SessionKey[];
  readonly totalSessionCount: number;
  readonly visibleSessionCount: number;
  readonly activeHiddenByFilter: boolean;
  readonly isFiltered: boolean;
};

function countSessions(repositories: readonly RepositoryGroup[]): number {
  let total = 0;
  for (const repository of repositories) {
    for (const worktree of repository.worktrees) {
      total += worktree.sessions.length;
    }
  }
  return total;
}

function worktreeMatchesQuery(worktree: WorktreeRecord, query: string): boolean {
  return (
    worktree.name.toLowerCase().includes(query) ||
    worktree.id.toLowerCase().includes(query) ||
    worktree.branch.toLowerCase().includes(query)
  );
}

export function filterRepositories(
  repositories: readonly RepositoryGroup[],
  query: string,
  collapsedRepoIds: ReadonlySet<string>,
  activeSelection: SessionKey | null,
): FilterResult {
  const normalizedQuery = query.trim().toLowerCase();
  const isFiltered = normalizedQuery.length > 0;
  const totalSessionCount = countSessions(repositories);

  const groups: FilteredRepositoryGroup[] = [];
  const visibleKeys: SessionKey[] = [];
  let visibleSessionCount = 0;
  let activeFoundInMatches = false;

  for (const repository of repositories) {
    const repoMatches = isFiltered && repository.name.toLowerCase().includes(normalizedQuery);
    const matchingWorktrees: WorktreeRecord[] = [];

    for (const worktree of repository.worktrees) {
      let matchingSessions = worktree.sessions;
      if (isFiltered && !repoMatches && !worktreeMatchesQuery(worktree, normalizedQuery)) {
        matchingSessions = worktree.sessions.filter(
          (session) =>
            session.title.toLowerCase().includes(normalizedQuery) ||
            session.id.toLowerCase().includes(normalizedQuery),
        );
        if (matchingSessions.length === 0) continue;
      }

      const nextWorktree =
        matchingSessions.length === worktree.sessions.length
          ? worktree
          : { ...worktree, sessions: matchingSessions };
      matchingWorktrees.push(nextWorktree);
      visibleSessionCount += nextWorktree.sessions.length;

      const isCollapsed = collapsedRepoIds.has(repository.id);
      for (const session of nextWorktree.sessions) {
        const key: SessionKey = { worktreeId: nextWorktree.id, sessionId: session.id };
        if (activeSelection !== null && sessionKeyEquals(key, activeSelection)) {
          activeFoundInMatches = true;
        }
        if (!isCollapsed) {
          visibleKeys.push(key);
        }
      }
    }

    if (!isFiltered || matchingWorktrees.length > 0) {
      groups.push({ repository, worktrees: matchingWorktrees });
    }
  }

  return {
    groups,
    visibleKeys,
    totalSessionCount,
    visibleSessionCount,
    activeHiddenByFilter: activeSelection !== null && isFiltered && !activeFoundInMatches,
    isFiltered,
  };
}

export function nextKeyboardSessionKey(
  visibleKeys: readonly SessionKey[],
  currentKey: SessionKey | null,
  direction: "next" | "prev" | "first" | "last",
): SessionKey | null {
  if (visibleKeys.length === 0) return null;
  if (direction === "first") return visibleKeys[0] ?? null;
  if (direction === "last") return visibleKeys[visibleKeys.length - 1] ?? null;

  const index =
    currentKey === null ? -1 : visibleKeys.findIndex((key) => sessionKeyEquals(key, currentKey));

  if (direction === "next") {
    if (index < 0) return visibleKeys[0] ?? null;
    return visibleKeys[Math.min(index + 1, visibleKeys.length - 1)] ?? null;
  }

  if (index < 0) return visibleKeys[visibleKeys.length - 1] ?? null;
  return visibleKeys[Math.max(index - 1, 0)] ?? null;
}
