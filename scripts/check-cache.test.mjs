import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { isStageCached, readCache, writeCache } from "./check-cache.mjs";

test("check-cache persists passing stage digests and misses when digest changes", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "machina-cache-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cachePath = join(dir, "cache.json");
  assert.deepEqual(readCache(cachePath), {});

  writeCache({ web: "abc123" }, cachePath);
  const loaded = readCache(cachePath);
  assert.equal(isStageCached(loaded, "web", "abc123"), true);
  assert.equal(isStageCached(loaded, "web", "def456"), false);
  assert.equal(isStageCached(loaded, "rust", "abc123"), false);

  writeFileSync(cachePath, "{not-json");
  assert.deepEqual(readCache(cachePath), {});
});
