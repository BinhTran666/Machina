import { describe, expect, it, vi } from "vitest";
import {
  activityTextLabel,
  changeCountLabel,
  createDemoCatalog,
  createLoadingCatalog,
  createSelectionRequestGuard,
  filterRepositories,
  formatHostStatusLabel,
  nextKeyboardSessionKey,
  reconcileSelectionAfterCatalogChange,
  reorderRepositories,
  repositoryMonogram,
  resolveSelection,
  sessionKeyEquals,
  sessionKeyToken,
  withHostConnection,
  withoutWorktree,
  type ResolvedSelection,
  type WorktreeCatalogState,
} from "../../../../src/features/worktrees/index";

type ReadyCatalog = Extract<WorktreeCatalogState, { readonly kind: "ready" }>;
type ReadySelection = Extract<ResolvedSelection, { readonly kind: "ready" }>;
type HostUnavailableSelection = Extract<ResolvedSelection, { readonly kind: "host-unavailable" }>;

function requireReadyCatalog(catalog: WorktreeCatalogState): ReadyCatalog {
  if (catalog.kind !== "ready") {
    throw new Error(`Expected ready catalog, got ${catalog.kind}`);
  }
  return catalog;
}

function requireReadySelection(selection: ResolvedSelection): ReadySelection {
  if (selection.kind !== "ready") {
    throw new Error(`Expected ready selection, got ${selection.kind}`);
  }
  return selection;
}

function requireHostUnavailableSelection(selection: ResolvedSelection): HostUnavailableSelection {
  if (selection.kind !== "host-unavailable") {
    throw new Error(`Expected host-unavailable selection, got ${selection.kind}`);
  }
  return selection;
}

describe("worktrees behavior", () => {
  it("AC1: selecting pine/main after oak/main resolves pine instead of colliding on sessionId", () => {
    const catalog = createDemoCatalog();

    const oakMain = requireReadySelection(
      resolveSelection(catalog, { worktreeId: "oak", sessionId: "main" }),
    );
    const pineMain = requireReadySelection(
      resolveSelection(catalog, { worktreeId: "pine", sessionId: "main" }),
    );

    expect(oakMain.kind).toBe("ready");
    expect(oakMain.worktree.id).toBe("oak");
    expect(oakMain.session.id).toBe("main");
    expect(oakMain.worktree.branch).toBe("feat/workbench-navigation");

    expect(pineMain.kind).toBe("ready");
    expect(pineMain.worktree.id).toBe("pine");
    expect(pineMain.session.id).toBe("main");
    expect(pineMain.worktree.branch).toBe("fix/wsl-relay-reconnect");
    expect(pineMain.host.id).toBe("host-wsl");

    expect(
      sessionKeyEquals(
        { worktreeId: "oak", sessionId: "main" },
        { worktreeId: "pine", sessionId: "main" },
      ),
    ).toBe(false);
    expect(
      sessionKeyEquals(
        { worktreeId: "oak", sessionId: "main" },
        { worktreeId: "oak", sessionId: "main" },
      ),
    ).toBe(true);
    expect(sessionKeyEquals(null, null)).toBe(true);
    expect(sessionKeyEquals({ worktreeId: "oak", sessionId: "main" }, null)).toBe(false);
    expect(sessionKeyToken({ worktreeId: "oak", sessionId: "main" })).not.toBe(
      sessionKeyToken({ worktreeId: "pine", sessionId: "main" }),
    );
    expect(sessionKeyToken({ worktreeId: "oak", sessionId: "main" })).toBe(
      JSON.stringify(["oak", "main"]),
    );
  });

  it("AC1: composite keys and resolution are strictly case-sensitive", () => {
    const catalog = createDemoCatalog();

    expect(
      sessionKeyEquals(
        { worktreeId: "Oak", sessionId: "main" },
        { worktreeId: "oak", sessionId: "main" },
      ),
    ).toBe(false);
    expect(
      sessionKeyEquals(
        { worktreeId: "oak", sessionId: "Main" },
        { worktreeId: "oak", sessionId: "main" },
      ),
    ).toBe(false);
    expect(resolveSelection(catalog, { worktreeId: "Oak", sessionId: "main" }).kind).toBe("none");
    expect(resolveSelection(catalog, { worktreeId: "oak", sessionId: "Main" }).kind).toBe("none");
  });

  it("AC1: reordering repositories preserves identity resolution", () => {
    const catalog = requireReadyCatalog(createDemoCatalog());
    const sameOrder = reorderRepositories(catalog.repositories, "default");
    expect(sameOrder).toBe(catalog.repositories);

    const reversed: WorktreeCatalogState = {
      ...catalog,
      repositories: reorderRepositories(catalog.repositories, "reverse"),
    };

    const oakMain = requireReadySelection(
      resolveSelection(reversed, { worktreeId: "oak", sessionId: "main" }),
    );
    const pineMain = requireReadySelection(
      resolveSelection(reversed, { worktreeId: "pine", sessionId: "main" }),
    );

    expect(oakMain.kind).toBe("ready");
    expect(oakMain.worktree.id).toBe("oak");
    expect(pineMain.kind).toBe("ready");
    expect(pineMain.worktree.id).toBe("pine");
    expect(pineMain.host.id).toBe("host-wsl");
  });

  it("display label helpers return explicit text labels", () => {
    expect(activityTextLabel("running")).toBe("Running");
    expect(activityTextLabel("waiting")).toBe("Waiting");
    expect(activityTextLabel("idle")).toBe("Idle");
    expect(activityTextLabel("needs-review")).toBe("Needs review");
    expect(activityTextLabel("error")).toBe("Error");

    expect(changeCountLabel([])).toBe("Clean");
    expect(
      changeCountLabel([{ path: "a.ts", status: "modified", additions: 1, deletions: 0 }]),
    ).toBe("1 file");
    expect(
      changeCountLabel([
        { path: "a.ts", status: "modified", additions: 1, deletions: 0 },
        { path: "b.ts", status: "added", additions: 2, deletions: 0 },
      ]),
    ).toBe("2 files");

    expect(formatHostStatusLabel({ kind: "connected", latencyMs: 12 })).toBe("Connected");
    expect(formatHostStatusLabel({ kind: "reconnecting", attempt: 2 })).toBe("Reconnecting…");
    expect(
      formatHostStatusLabel({ kind: "unavailable", reason: "closed", lastSeenLabel: "2m ago" }),
    ).toBe("Unavailable");
  });

  it("AC2: filtering matches branch, session, and keeps empty repos only when unfiltered", () => {
    const catalog = requireReadyCatalog(createDemoCatalog());
    const active = { worktreeId: "oak", sessionId: "main" };

    const unfiltered = filterRepositories(catalog.repositories, "   ", new Set(), active);
    expect(unfiltered.isFiltered).toBe(false);
    expect(unfiltered.groups.length).toBe(3);
    expect(unfiltered.groups[2]?.repository.id).toBe("repo-docs");
    expect(unfiltered.groups[2]?.worktrees.length).toBe(0);
    expect(unfiltered.totalSessionCount).toBe(6);
    expect(unfiltered.visibleSessionCount).toBe(6);
    expect(unfiltered.activeHiddenByFilter).toBe(false);

    const byBranch = filterRepositories(catalog.repositories, "FIX/WSL-RELAY", new Set(), active);
    expect(byBranch.isFiltered).toBe(true);
    expect(byBranch.groups.length).toBe(1);
    expect(byBranch.groups[0]?.worktrees.length).toBe(1);
    expect(byBranch.groups[0]?.worktrees[0]?.id).toBe("pine");
    expect(byBranch.visibleSessionCount).toBe(2);
    expect(byBranch.activeHiddenByFilter).toBe(true);

    const bySharedBranchToken = filterRepositories(
      catalog.repositories,
      "WSL-RELAY",
      new Set(),
      active,
    );
    expect(bySharedBranchToken.groups.length).toBe(2);
    expect(
      bySharedBranchToken.groups.flatMap((group) => group.worktrees.map((wt) => wt.id)),
    ).toEqual(["pine", "cedar"]);

    const bySession = filterRepositories(catalog.repositories, "Audit theme", new Set(), active);
    expect(bySession.groups.length).toBe(1);
    expect(bySession.groups[0]?.worktrees[0]?.id).toBe("oak");
    expect(bySession.groups[0]?.worktrees[0]?.sessions.map((session) => session.id)).toEqual([
      "review",
    ]);
    expect(bySession.activeHiddenByFilter).toBe(true);

    const byRepoPrefix = filterRepositories(catalog.repositories, "machina", new Set(), active);
    expect(byRepoPrefix.groups.map((group) => group.repository.id)).toEqual([
      "repo-core",
      "repo-protocol",
    ]);

    const zeroMatches = filterRepositories(
      catalog.repositories,
      "nonexistent-branch",
      new Set(),
      active,
    );
    expect(zeroMatches.groups.length).toBe(0);
    expect(zeroMatches.visibleKeys.length).toBe(0);
    expect(zeroMatches.visibleSessionCount).toBe(0);
    expect(zeroMatches.activeHiddenByFilter).toBe(true);
  });

  it("AC2: collapsed repos skip keyboard targets without marking active session hidden by filter", () => {
    const catalog = requireReadyCatalog(createDemoCatalog());
    const active = { worktreeId: "oak", sessionId: "main" };

    const collapsed = filterRepositories(catalog.repositories, "", new Set(["repo-core"]), active);
    expect(collapsed.activeHiddenByFilter).toBe(false);
    expect(collapsed.visibleKeys).toEqual([
      { worktreeId: "cedar", sessionId: "protocol-audit" },
      { worktreeId: "birch", sessionId: "verify" },
    ]);

    expect(nextKeyboardSessionKey([], active, "next")).toBeNull();
    expect(nextKeyboardSessionKey(collapsed.visibleKeys, null, "first")).toEqual({
      worktreeId: "cedar",
      sessionId: "protocol-audit",
    });
    expect(nextKeyboardSessionKey(collapsed.visibleKeys, null, "last")).toEqual({
      worktreeId: "birch",
      sessionId: "verify",
    });
    expect(nextKeyboardSessionKey(collapsed.visibleKeys, null, "next")).toEqual({
      worktreeId: "cedar",
      sessionId: "protocol-audit",
    });
    expect(nextKeyboardSessionKey(collapsed.visibleKeys, null, "prev")).toEqual({
      worktreeId: "birch",
      sessionId: "verify",
    });
    expect(
      nextKeyboardSessionKey(
        collapsed.visibleKeys,
        { worktreeId: "cedar", sessionId: "protocol-audit" },
        "next",
      ),
    ).toEqual({ worktreeId: "birch", sessionId: "verify" });
    expect(
      nextKeyboardSessionKey(
        collapsed.visibleKeys,
        { worktreeId: "birch", sessionId: "verify" },
        "next",
      ),
    ).toEqual({ worktreeId: "birch", sessionId: "verify" });
    expect(
      nextKeyboardSessionKey(
        collapsed.visibleKeys,
        { worktreeId: "cedar", sessionId: "protocol-audit" },
        "prev",
      ),
    ).toEqual({ worktreeId: "cedar", sessionId: "protocol-audit" });
  });

  it("AC4: catalog mutations reconcile removed worktrees and offline hosts safely", () => {
    const catalog = createDemoCatalog();
    const oakMain = { worktreeId: "oak", sessionId: "main" };
    const pineMain = { worktreeId: "pine", sessionId: "main" };

    expect(reconcileSelectionAfterCatalogChange(createLoadingCatalog(), oakMain)).toEqual(oakMain);

    const withoutPine = withoutWorktree(catalog, "pine");
    expect(reconcileSelectionAfterCatalogChange(withoutPine, oakMain)).toEqual(oakMain);
    expect(reconcileSelectionAfterCatalogChange(withoutPine, pineMain)).toBeNull();

    const wslUnavailable = withHostConnection(catalog, "host-wsl", {
      kind: "unavailable",
      reason: "Relay disconnected",
      lastSeenLabel: "2m ago",
    });
    expect(reconcileSelectionAfterCatalogChange(wslUnavailable, pineMain)).toEqual(pineMain);
    const resolved = requireHostUnavailableSelection(resolveSelection(wslUnavailable, pineMain));
    expect(resolved.kind).toBe("host-unavailable");
    expect(resolved.host.id).toBe("host-wsl");
    expect(resolved.worktree.id).toBe("pine");
  });

  it("AC4: selection request guard rejects stale or cleared responses", () => {
    const guard = createSelectionRequestGuard();
    const oakMain = { worktreeId: "oak", sessionId: "main" };
    const pineMain = { worktreeId: "pine", sessionId: "main" };

    const oakToken = guard.begin(oakMain);
    expect(guard.currentGeneration()).toBe(oakToken);
    expect(guard.canCommit(oakToken, oakMain)).toBe(true);

    const pineToken = guard.begin(pineMain);
    expect(pineToken).toBeGreaterThan(oakToken);
    expect(guard.canCommit(oakToken, oakMain)).toBe(false);
    expect(guard.canCommit(pineToken, oakMain)).toBe(false);
    expect(guard.canCommit(pineToken, pineMain)).toBe(true);

    const clearToken = guard.begin(null);
    expect(clearToken).toBeGreaterThan(pineToken);
    expect(guard.canCommit(pineToken, pineMain)).toBe(false);
    expect(guard.canCommit(clearToken, pineMain)).toBe(false);
  });

  it("repositoryMonogram preserves grapheme clusters for emoji and combining diacritics", () => {
    expect(repositoryMonogram("machina")).toBe("MA");
    expect(repositoryMonogram("machina-core")).toBe("MC");
    expect(repositoryMonogram("🚀-rocket")).toBe("🚀R");
    expect(repositoryMonogram("🔥app")).toBe("🔥A");
    expect(repositoryMonogram("e\u0301clair-tools")).toBe("E\u0301T");
    expect(repositoryMonogram("   ")).toBe("");
  });

  it("repositoryMonogram preserves joined emoji and combining marks when Intl.Segmenter is unavailable", async () => {
    const originalSegmenter = Intl.Segmenter;
    try {
      Object.defineProperty(Intl, "Segmenter", {
        configurable: true,
        writable: true,
        value: undefined,
      });
      vi.resetModules();
      const freshModel = await import("../../../../src/features/worktrees/model");
      expect(freshModel.repositoryMonogram("👩‍💻-tools")).toBe("👩‍💻T");
      expect(freshModel.repositoryMonogram("e\u0301clair-tools")).toBe("E\u0301T");
      expect(freshModel.repositoryMonogram("🇺🇸-app")).toBe("🇺🇸A");
    } finally {
      Object.defineProperty(Intl, "Segmenter", {
        configurable: true,
        writable: true,
        value: originalSegmenter,
      });
      vi.resetModules();
    }
  });
});
