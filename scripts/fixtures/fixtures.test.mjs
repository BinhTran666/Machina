import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  matchFixtureIds,
  resolveReferencePng,
  resolveThemes,
  safeFixtureSlug,
} from "./fixture-paths.mjs";
import { createMcpHandler } from "./fixtures-mcp-server.mjs";

test("safeFixtureSlug rejects traversal and normalizes valid ids", () => {
  assert.equal(
    safeFixtureSlug("design-system/primitives/Button:variants"),
    "design-system__primitives__Button--variants",
  );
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

test("matchFixtureIds supports exact ids, component prefixes, and globs", () => {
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

test("resolveReferencePng resolves explicit paths and slug lookups", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "machina-refs-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(dir, { recursive: true });
  const slug = safeFixtureSlug("ui/button:variants");
  const refFile = join(dir, `${slug}.dark.png`);
  writeFileSync(refFile, "fake-png");
  assert.equal(resolveReferencePng(refFile, "dark", [dir]), refFile);
  assert.equal(resolveReferencePng("ui/button:variants", "dark", [dir]), refFile);
  assert.throws(() => resolveReferencePng("ui/missing:variants", "dark", [dir]), /No reference/);
});

test("MCP handler advertises all three fixture tools and validates required arguments", async () => {
  const handler = createMcpHandler(async () => ({
    listFixtures: async () => [{ id: "design-system/primitives/Button:variants", file: "a.tsx" }],
    screenshotFixtures: async () => ({ results: [] }),
    stitchSideBySide: async () => ({ path: "out.png", width: 100, height: 50 }),
  }));
  const init = await handler({ method: "initialize", params: { protocolVersion: "2025-06-18" } });
  assert.equal(init.serverInfo.name, "machina-component-fixtures");
  const tools = await handler({ method: "tools/list" });
  assert.deepEqual(
    tools.tools.map((tool) => tool.name),
    ["list_fixtures", "screenshot_fixture", "compare_fixture"],
  );
  const badShot = await handler({
    method: "tools/call",
    params: { name: "screenshot_fixture", arguments: {} },
  });
  assert.equal(badShot.isError, true);
  const list = await handler({
    method: "tools/call",
    params: { name: "list_fixtures", arguments: { filter: "Button" } },
  });
  assert.match(list.content[0].text, /Button:variants/);
});
