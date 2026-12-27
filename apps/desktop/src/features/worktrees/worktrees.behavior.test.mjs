import assert from "node:assert/strict";
import path from "node:path";
import { after, before, test } from "node:test";
import { createServer } from "vite";

const DESKTOP_ROOT = path.resolve("apps/desktop");

let server = null;
let mod = null;

before(async () => {
  server = await createServer({
    configFile: path.join(DESKTOP_ROOT, "vite.fixtures.config.ts"),
    logLevel: "error",
    server: { middlewareMode: true },
    appType: "custom",
  });
  mod = await server.ssrLoadModule("/src/features/worktrees/index.ts");
});

after(async () => {
  if (server) {
    await server.close();
  }
});

test("AC1: selecting pine/main after oak/main resolves pine instead of colliding on sessionId", () => {
  const catalog = mod.createDemoCatalog();

  const oakMain = mod.resolveSelection(catalog, { worktreeId: "oak", sessionId: "main" });
  const pineMain = mod.resolveSelection(catalog, { worktreeId: "pine", sessionId: "main" });

  assert.equal(oakMain.kind, "ready");
  assert.equal(oakMain.worktree.id, "oak");
  assert.equal(oakMain.session.id, "main");
  assert.equal(oakMain.worktree.branch, "feat/workbench-navigation");

  assert.equal(pineMain.kind, "ready");
  assert.equal(pineMain.worktree.id, "pine");
  assert.equal(pineMain.session.id, "main");
  assert.equal(pineMain.worktree.branch, "fix/wsl-relay-reconnect");
  assert.equal(pineMain.host.id, "host-wsl");

  assert.equal(
    mod.sessionKeyEquals(
      { worktreeId: "oak", sessionId: "main" },
      { worktreeId: "pine", sessionId: "main" },
    ),
    false,
  );
  assert.equal(
    mod.sessionKeyEquals(
      { worktreeId: "oak", sessionId: "main" },
      { worktreeId: "oak", sessionId: "main" },
    ),
    true,
  );
  assert.equal(mod.sessionKeyEquals(null, null), true);
  assert.equal(mod.sessionKeyEquals({ worktreeId: "oak", sessionId: "main" }, null), false);
  assert.notEqual(
    mod.sessionKeyToken({ worktreeId: "oak", sessionId: "main" }),
    mod.sessionKeyToken({ worktreeId: "pine", sessionId: "main" }),
  );
  assert.equal(
    mod.sessionKeyToken({ worktreeId: "oak", sessionId: "main" }),
    JSON.stringify(["oak", "main"]),
  );
});

test("AC1: composite keys and resolution are strictly case-sensitive", () => {
  const catalog = mod.createDemoCatalog();

  assert.equal(
    mod.sessionKeyEquals(
      { worktreeId: "Oak", sessionId: "main" },
      { worktreeId: "oak", sessionId: "main" },
    ),
    false,
  );
  assert.equal(
    mod.sessionKeyEquals(
      { worktreeId: "oak", sessionId: "Main" },
      { worktreeId: "oak", sessionId: "main" },
    ),
    false,
  );
  assert.equal(
    mod.resolveSelection(catalog, { worktreeId: "Oak", sessionId: "main" }).kind,
    "none",
  );
  assert.equal(
    mod.resolveSelection(catalog, { worktreeId: "oak", sessionId: "Main" }).kind,
    "none",
  );
});

test("AC1: reordering repositories preserves identity resolution", () => {
  const catalog = mod.createDemoCatalog();
  const sameOrder = mod.reorderRepositories(catalog.repositories, "default");
  assert.equal(sameOrder, catalog.repositories);

  const reversed = {
    ...catalog,
    repositories: mod.reorderRepositories(catalog.repositories, "reverse"),
  };

  const oakMain = mod.resolveSelection(reversed, { worktreeId: "oak", sessionId: "main" });
  const pineMain = mod.resolveSelection(reversed, { worktreeId: "pine", sessionId: "main" });

  assert.equal(oakMain.kind, "ready");
  assert.equal(oakMain.worktree.id, "oak");
  assert.equal(pineMain.kind, "ready");
  assert.equal(pineMain.worktree.id, "pine");
  assert.equal(pineMain.host.id, "host-wsl");
});

test("display label helpers return explicit text labels", () => {
  assert.equal(mod.activityTextLabel("running"), "Running");
  assert.equal(mod.activityTextLabel("waiting"), "Waiting");
  assert.equal(mod.activityTextLabel("idle"), "Idle");
  assert.equal(mod.activityTextLabel("needs-review"), "Needs review");
  assert.equal(mod.activityTextLabel("error"), "Error");

  assert.equal(mod.changeCountLabel([]), "Clean");
  assert.equal(
    mod.changeCountLabel([{ path: "a.ts", status: "modified", additions: 1, deletions: 0 }]),
    "1 file",
  );
  assert.equal(
    mod.changeCountLabel([
      { path: "a.ts", status: "modified", additions: 1, deletions: 0 },
      { path: "b.ts", status: "added", additions: 2, deletions: 0 },
    ]),
    "2 files",
  );

  assert.equal(mod.formatHostStatusLabel({ kind: "connected", latencyMs: 12 }), "Connected");
  assert.equal(mod.formatHostStatusLabel({ kind: "reconnecting", attempt: 2 }), "Reconnecting…");
  assert.equal(
    mod.formatHostStatusLabel({ kind: "unavailable", reason: "closed", lastSeenLabel: "2m ago" }),
    "Unavailable",
  );
});

test("AC2: filtering matches branch, session, and keeps empty repos only when unfiltered", () => {
  const catalog = mod.createDemoCatalog();
  const active = { worktreeId: "oak", sessionId: "main" };

  const unfiltered = mod.filterRepositories(catalog.repositories, "   ", new Set(), active);
  assert.equal(unfiltered.isFiltered, false);
  assert.equal(unfiltered.groups.length, 3);
  assert.equal(unfiltered.groups[2].repository.id, "repo-docs");
  assert.equal(unfiltered.groups[2].worktrees.length, 0);
  assert.equal(unfiltered.totalSessionCount, 6);
  assert.equal(unfiltered.visibleSessionCount, 6);
  assert.equal(unfiltered.activeHiddenByFilter, false);

  const byBranch = mod.filterRepositories(catalog.repositories, "FIX/WSL-RELAY", new Set(), active);
  assert.equal(byBranch.isFiltered, true);
  assert.equal(byBranch.groups.length, 1);
  assert.equal(byBranch.groups[0].worktrees.length, 1);
  assert.equal(byBranch.groups[0].worktrees[0].id, "pine");
  assert.equal(byBranch.visibleSessionCount, 2);
  assert.equal(byBranch.activeHiddenByFilter, true);

  const bySharedBranchToken = mod.filterRepositories(
    catalog.repositories,
    "WSL-RELAY",
    new Set(),
    active,
  );
  assert.equal(bySharedBranchToken.groups.length, 2);
  assert.deepEqual(
    bySharedBranchToken.groups.flatMap((group) => group.worktrees.map((wt) => wt.id)),
    ["pine", "cedar"],
  );

  const bySession = mod.filterRepositories(catalog.repositories, "Audit theme", new Set(), active);
  assert.equal(bySession.groups.length, 1);
  assert.equal(bySession.groups[0].worktrees[0].id, "oak");
  assert.deepEqual(
    bySession.groups[0].worktrees[0].sessions.map((session) => session.id),
    ["review"],
  );
  assert.equal(bySession.activeHiddenByFilter, true);

  const byRepoPrefix = mod.filterRepositories(catalog.repositories, "machina", new Set(), active);
  assert.deepEqual(
    byRepoPrefix.groups.map((group) => group.repository.id),
    ["repo-core", "repo-protocol"],
  );

  const zeroMatches = mod.filterRepositories(
    catalog.repositories,
    "nonexistent-branch",
    new Set(),
    active,
  );
  assert.equal(zeroMatches.groups.length, 0);
  assert.equal(zeroMatches.visibleKeys.length, 0);
  assert.equal(zeroMatches.visibleSessionCount, 0);
  assert.equal(zeroMatches.activeHiddenByFilter, true);
});

test("AC2: collapsed repos skip keyboard targets without marking active session hidden by filter", () => {
  const catalog = mod.createDemoCatalog();
  const active = { worktreeId: "oak", sessionId: "main" };

  const collapsed = mod.filterRepositories(
    catalog.repositories,
    "",
    new Set(["repo-core"]),
    active,
  );
  assert.equal(collapsed.activeHiddenByFilter, false);
  assert.deepEqual(collapsed.visibleKeys, [
    { worktreeId: "cedar", sessionId: "protocol-audit" },
    { worktreeId: "birch", sessionId: "verify" },
  ]);

  assert.equal(mod.nextKeyboardSessionKey([], active, "next"), null);
  assert.deepEqual(mod.nextKeyboardSessionKey(collapsed.visibleKeys, null, "first"), {
    worktreeId: "cedar",
    sessionId: "protocol-audit",
  });
  assert.deepEqual(mod.nextKeyboardSessionKey(collapsed.visibleKeys, null, "last"), {
    worktreeId: "birch",
    sessionId: "verify",
  });
  assert.deepEqual(mod.nextKeyboardSessionKey(collapsed.visibleKeys, null, "next"), {
    worktreeId: "cedar",
    sessionId: "protocol-audit",
  });
  assert.deepEqual(mod.nextKeyboardSessionKey(collapsed.visibleKeys, null, "prev"), {
    worktreeId: "birch",
    sessionId: "verify",
  });
  assert.deepEqual(
    mod.nextKeyboardSessionKey(
      collapsed.visibleKeys,
      { worktreeId: "cedar", sessionId: "protocol-audit" },
      "next",
    ),
    { worktreeId: "birch", sessionId: "verify" },
  );
  assert.deepEqual(
    mod.nextKeyboardSessionKey(
      collapsed.visibleKeys,
      { worktreeId: "birch", sessionId: "verify" },
      "next",
    ),
    { worktreeId: "birch", sessionId: "verify" },
  );
  assert.deepEqual(
    mod.nextKeyboardSessionKey(
      collapsed.visibleKeys,
      { worktreeId: "cedar", sessionId: "protocol-audit" },
      "prev",
    ),
    { worktreeId: "cedar", sessionId: "protocol-audit" },
  );
});

test("AC4: catalog mutations reconcile removed worktrees and offline hosts safely", () => {
  const catalog = mod.createDemoCatalog();
  const oakMain = { worktreeId: "oak", sessionId: "main" };
  const pineMain = { worktreeId: "pine", sessionId: "main" };

  assert.deepEqual(
    mod.reconcileSelectionAfterCatalogChange(mod.createLoadingCatalog(), oakMain),
    oakMain,
  );

  const withoutPine = mod.withoutWorktree(catalog, "pine");
  assert.deepEqual(mod.reconcileSelectionAfterCatalogChange(withoutPine, oakMain), oakMain);
  assert.equal(mod.reconcileSelectionAfterCatalogChange(withoutPine, pineMain), null);

  const wslUnavailable = mod.withHostConnection(catalog, "host-wsl", {
    kind: "unavailable",
    reason: "Relay disconnected",
    lastSeenLabel: "2m ago",
  });
  assert.deepEqual(mod.reconcileSelectionAfterCatalogChange(wslUnavailable, pineMain), pineMain);
  const resolved = mod.resolveSelection(wslUnavailable, pineMain);
  assert.equal(resolved.kind, "host-unavailable");
  assert.equal(resolved.host.id, "host-wsl");
  assert.equal(resolved.worktree.id, "pine");
});

test("AC4: selection request guard rejects stale or cleared responses", () => {
  const guard = mod.createSelectionRequestGuard();
  const oakMain = { worktreeId: "oak", sessionId: "main" };
  const pineMain = { worktreeId: "pine", sessionId: "main" };

  const oakToken = guard.begin(oakMain);
  assert.equal(guard.currentGeneration(), oakToken);
  assert.equal(guard.canCommit(oakToken, oakMain), true);

  const pineToken = guard.begin(pineMain);
  assert.ok(pineToken > oakToken);
  assert.equal(guard.canCommit(oakToken, oakMain), false);
  assert.equal(guard.canCommit(pineToken, oakMain), false);
  assert.equal(guard.canCommit(pineToken, pineMain), true);

  const clearToken = guard.begin(null);
  assert.ok(clearToken > pineToken);
  assert.equal(guard.canCommit(pineToken, pineMain), false);
  assert.equal(guard.canCommit(clearToken, pineMain), false);
});
