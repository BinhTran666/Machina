import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  computeWorkspaceHash,
  isStageCached,
  readCache,
  recordStagePass,
  writeCache,
} from "./check-cache.mjs";

function initTempRepo(t) {
  const dir = mkdtempSync(join(tmpdir(), "machina-cache-repo-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  mkdirSync(join(dir, "apps/desktop/src"), { recursive: true });
  writeFileSync(join(dir, ".gitignore"), "apps/desktop/src/ignored.ts\n");
  writeFileSync(join(dir, "apps/desktop/src/a.ts"), "export const a = 1;\n");
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  return dir;
}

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

test("recordStagePass refuses to cache when workspace digest changed during run", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "machina-cache-race-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cachePath = join(dir, "cache.json");
  const cache = {};
  assert.equal(recordStagePass(cache, "web", "digest-a", "digest-b", cachePath), false);
  assert.equal(isStageCached(readCache(cachePath), "web", "digest-a"), false);
  assert.equal(recordStagePass(cache, "web", "digest-b", "digest-b", cachePath), true);
  assert.equal(isStageCached(readCache(cachePath), "web", "digest-b"), true);
});

test("computeWorkspaceHash includes ignored files under apps/desktop/src for policy", (t) => {
  const dir = initTempRepo(t);
  const before = computeWorkspaceHash("policy", dir);
  writeFileSync(join(dir, "apps/desktop/src/ignored.ts"), "export const x = 1;\n");
  const afterCreate = computeWorkspaceHash("policy", dir);
  assert.notEqual(before, afterCreate);
  writeFileSync(join(dir, "apps/desktop/src/ignored.ts"), "export const x = 2;\n");
  const afterEdit = computeWorkspaceHash("policy", dir);
  assert.notEqual(afterCreate, afterEdit);
});

test("computeWorkspaceHash distinguishes dangling symlink from deleted file", (t) => {
  const dir = initTempRepo(t);
  const target = join(dir, "apps/desktop/src/a.ts");
  unlinkSync(target);
  const deletedHash = computeWorkspaceHash("web", dir);
  try {
    symlinkSync("missing-target.ts", target);
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "EPERM") {
      t.skip("OS refused unprivileged symlink creation");
      return;
    }
    throw error;
  }
  const symlinkHash = computeWorkspaceHash("web", dir);
  assert.notEqual(deletedHash, symlinkHash);
});
