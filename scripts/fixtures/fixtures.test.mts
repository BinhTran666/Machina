import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  assertSafeLocalReferencePath,
  matchFixtureIds,
  matchGlob,
  resolveReferencePng,
  resolveThemes,
  safeFixtureSlug,
} from "./fixture-paths.mts";
import { createFixtureSession } from "./fixture-runner.mts";
import {
  createMcpHandler,
  createSessionCache,
  processJsonRpcLine,
} from "./fixtures-mcp-server.mts";

test("safeFixtureSlug rejects traversal and preserves distinct fixture identity", () => {
  const slashId = safeFixtureSlug("a/b:example");
  const underscoreId = safeFixtureSlug("a__b:example");
  assert.notEqual(slashId, underscoreId);
  assert.match(slashId, /^a__b--example\.[0-9a-f]{8}$/);
  for (const bad of ["", "../escape", "a\\b", "id with spaces", "a;rm -rf /"]) {
    assert.throws(() => safeFixtureSlug(bad), /Unsafe|non-empty/);
  }
});

test("resolveThemes expands presets and rejects invalid values", () => {
  assert.deepEqual(resolveThemes("both"), ["dark", "light"]);
  assert.deepEqual(resolveThemes("all"), ["dark", "light", "high-contrast"]);
  assert.deepEqual(resolveThemes("light"), ["light"]);
  assert.throws(() => resolveThemes("neon"), /Invalid theme/);
});

test("matchGlob handles repeated stars without backtracking and matches normal globs", () => {
  const longId = `${"a".repeat(80)}b`;
  assert.equal(matchGlob(`${"a*".repeat(20)}c`, longId), false);
  assert.equal(
    matchGlob("design-system/*:variants", "design-system/primitives/Button:variants"),
    true,
  );
  assert.equal(matchGlob("a***b", "axxxb"), true);
  const known = [
    "design-system/primitives/Button:variants",
    "design-system/primitives/Button:sizes",
    "design-system/primitives/SecuritySurface:approvalCard",
  ];
  assert.deepEqual(matchFixtureIds(known, ["design-system/primitives/Button"]).ids, [
    "design-system/primitives/Button:sizes",
    "design-system/primitives/Button:variants",
  ]);
  assert.deepEqual(matchFixtureIds(known, ["*Security*"]).ids, [
    "design-system/primitives/SecuritySurface:approvalCard",
  ]);
  assert.deepEqual(matchFixtureIds(known, ["missing/Item"]).missing, ["missing/Item"]);
});

test("resolveReferencePng resolves paths, enforces restrictToRefs, and supports slugs", (t) => {
  const root = mkdtempSync(join(tmpdir(), "machina-refs-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const allowed = join(root, "refs");
  const outside = join(root, "outside");
  mkdirSync(allowed, { recursive: true });
  mkdirSync(outside, { recursive: true });
  const slug = safeFixtureSlug("ui/button:variants");
  const insideFile = join(allowed, `${slug}.dark.png`);
  const outsideFile = join(outside, "secret.png");
  writeFileSync(insideFile, "fake-png");
  writeFileSync(outsideFile, "secret-png");

  assert.equal(
    resolveReferencePng(insideFile, "dark", [allowed], { restrictToRefs: true }),
    insideFile,
  );
  assert.equal(resolveReferencePng("ui/button:variants", "dark", [allowed]), insideFile);
  assert.throws(
    () => resolveReferencePng(outsideFile, "dark", [allowed], { restrictToRefs: true }),
    /allowed fixture reference/,
  );
  assert.equal(resolveReferencePng(outsideFile, "dark", [allowed]), outsideFile);
  assert.throws(
    () => resolveReferencePng("ui/missing:variants", "dark", [allowed]),
    /No reference/,
  );
});

test("assertSafeLocalReferencePath rejects UNC, device namespaces, and ADS colons before fs access", () => {
  for (const bad of [
    "\\\\attacker.example\\share\\shot.png",
    "//attacker.example/share/shot.png",
    "/\\attacker.example/share/shot.png",
    "\\/attacker.example/share/shot.png",
    "\\\\.\\pipe\\foo.png",
    "\\\\?\\C:\\temp\\shot.png",
    "C:\\temp\\shot.png:hidden",
    "shot.png:stream",
  ]) {
    assert.throws(() => assertSafeLocalReferencePath(bad), /UNC|alternate data stream/);
  }
  assert.doesNotThrow(() => assertSafeLocalReferencePath("C:\\temp\\shot.png"));
  assert.doesNotThrow(() =>
    assertSafeLocalReferencePath("ui/button:variants", { checkAds: false }),
  );
});

test("createFixtureSession closes acquired resources on startup failure", async () => {
  let closed = [];
  await assert.rejects(
    () =>
      createFixtureSession({
        loadVite: async () => ({
          createServer: async () => ({
            listen: async () => {
              throw new Error("listen failed");
            },
            close: async () => {
              closed.push("vite");
            },
          }),
        }),
        launchBrowser: async () => {
          closed.push("browser-should-not-start");
          throw new Error("unexpected");
        },
      }),
    /listen failed/,
  );
  assert.deepEqual(closed, ["vite"]);

  closed = [];
  await assert.rejects(
    () =>
      createFixtureSession({
        loadVite: async () => ({
          createServer: async () => ({
            listen: async () => {},
            httpServer: { address: () => ({ port: 12345 }) },
            close: async () => {
              closed.push("vite");
            },
          }),
        }),
        launchBrowser: async () => {
          throw new Error("browser launch failed");
        },
      }),
    /browser launch failed/,
  );
  assert.deepEqual(closed, ["vite"]);
});

test("createSessionCache clears rejected session promise and retries", async () => {
  let calls = 0;
  const cache = createSessionCache(async () => {
    calls += 1;
    if (calls === 1) throw new Error("transient boot failure");
    return { id: calls, close: async () => {} };
  });
  await assert.rejects(() => cache.getSession(), /transient boot failure/);
  const second = await cache.getSession();
  const third = await cache.getSession();
  assert.equal(second.id, 2);
  assert.equal(second, third);
  await cache.closeSession();
});

test("processJsonRpcLine rejects non-object frames without breaking later requests", async () => {
  const frames = [];
  const handler = createMcpHandler(async () => ({
    listFixtures: async () => [],
    screenshotFixtures: async () => ({ results: [] }),
    stitchSideBySide: async () => ({ path: "out.png", width: 100, height: 50 }),
  }));
  await processJsonRpcLine("null", handler, (frame) => frames.push(frame));
  await processJsonRpcLine("[1,2]", handler, (frame) => frames.push(frame));
  await processJsonRpcLine('{"jsonrpc":"2.0","id":7,"method":"ping"}', handler, (frame) =>
    frames.push(frame),
  );
  assert.equal(frames[0].error.code, -32600);
  assert.equal(frames[1].error.code, -32600);
  assert.deepEqual(frames[2], { jsonrpc: "2.0", id: 7, result: {} });
});

test("justfile keeps workflow recipes and desktop examples select one positional theme", () => {
  const summary = execFileSync("just", ["--summary"], { encoding: "utf8" }).trim().split(/\s+/);
  for (const recipe of [
    "backlog",
    "next",
    "issue",
    "spec-check",
    "decisions",
    "review",
    "pr-reviews",
    "tracker-sync",
    "fixtures-shot",
    "fixtures-compare",
  ]) {
    assert.ok(summary.includes(recipe), `Missing just recipe: ${recipe}`);
  }
  const desktopAgents = readFileSync("apps/desktop/AGENTS.md", "utf8");
  const examples = [...desktopAgents.matchAll(/`just (fixtures-(?:shot|compare)) ([^`]+)`/g)];
  const examplesToCheck: [string, number][] = [
    ["fixtures-shot", 1],
    ["fixtures-compare", 2],
  ];
  for (const [recipe, inputs] of examplesToCheck) {
    const example = examples.find(([, name]) => name === recipe);
    assert.ok(example, `Missing desktop example for ${recipe}`);
    const args = example[2].trim().split(/\s+/);
    assert.equal(args.length, inputs + 1, example[0]);
    assert.equal(resolveThemes(args[inputs]).length, 1, example[0]);
  }
});
