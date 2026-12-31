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

test("a cached Rust check misses when an ignored desktop source starts importing a fixture", (t) => {
  const dir = initTempRepo(t);
  const ignored = join(dir, "apps/desktop/src/ignored.ts");
  const cachePath = join(dir, ".git", "check-cache.json");
  writeFileSync(join(dir, "main.rs"), "fn main() {}\n");
  writeFileSync(ignored, "export const x = 1;\n");
  const before = computeWorkspaceHash("rust", dir);
  recordStagePass({}, "rust", before, computeWorkspaceHash("rust", dir), cachePath);
  const cache = readCache(cachePath);
  assert.equal(isStageCached(cache, "rust", computeWorkspaceHash("rust", dir)), true);

  writeFileSync(ignored, 'import "./component.fixture";\n');
  assert.equal(isStageCached(cache, "rust", computeWorkspaceHash("rust", dir)), false);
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

test("computeWorkspaceHash invalidates stages for ignored desktop tests and relevant configs", (t) => {
  const dir = initTempRepo(t);
  mkdirSync(join(dir, "apps/desktop/tests/unit"), { recursive: true });
  mkdirSync(join(dir, "apps/desktop/tests/e2e"), { recursive: true });
  writeFileSync(
    join(dir, ".gitignore"),
    `${[
      "apps/desktop/src/ignored.ts",
      "apps/desktop/tests/unit/ignored.test.ts",
      "apps/desktop/tests/e2e/ignored.spec.ts",
      "apps/desktop/vitest.config.ts",
      "apps/desktop/playwright.config.ts",
      "apps/desktop/tsconfig.test.json",
    ].join("\n")}\n`,
  );
  execFileSync("git", ["add", ".gitignore"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "ignore desktop test inputs"], { cwd: dir });

  const tests = [
    "apps/desktop/tests/unit/ignored.test.ts",
    "apps/desktop/tests/e2e/ignored.spec.ts",
  ];
  const webInputs = [
    ...tests,
    "apps/desktop/vitest.config.ts",
    "apps/desktop/playwright.config.ts",
    "apps/desktop/tsconfig.test.json",
  ];
  for (const [stage, files] of [
    ["policy", tests],
    ["rust", tests],
    ["web", webInputs],
    ["desktop-tests", webInputs],
  ]) {
    const empty = computeWorkspaceHash(stage, dir);
    for (const rel of files) {
      writeFileSync(join(dir, rel), `// ${stage}\n`);
      const created = computeWorkspaceHash(stage, dir);
      assert.notEqual(empty, created, `${stage} cache must miss when ${rel} is created`);
      writeFileSync(join(dir, rel), `// ${stage} updated\n`);
      const updated = computeWorkspaceHash(stage, dir);
      assert.notEqual(created, updated, `${stage} cache must miss when ${rel} is modified`);
      unlinkSync(join(dir, rel));
    }
  }
});

test("computeWorkspaceHash invalidates desktop-tests when browser or CI env changes", (t) => {
  const dir = initTempRepo(t);
  const baseDesktop = computeWorkspaceHash("desktop-tests", dir, {});
  const overrideDesktop = computeWorkspaceHash("desktop-tests", dir, {
    MACHINA_FIXTURES_BROWSER: "/custom/chromium",
  });
  const browsersPathDesktop = computeWorkspaceHash("desktop-tests", dir, {
    PLAYWRIGHT_BROWSERS_PATH: "/custom/ms-playwright",
  });
  const localAppDataDesktop = computeWorkspaceHash("desktop-tests", dir, {
    LOCALAPPDATA: "C:\\Users\\alt\\AppData\\Local",
  });
  const programFilesDesktop = computeWorkspaceHash("desktop-tests", dir, {
    PROGRAMFILES: "D:\\Programs",
  });
  const programFilesX86Desktop = computeWorkspaceHash("desktop-tests", dir, {
    "PROGRAMFILES(X86)": "D:\\Programs (x86)",
  });
  const ciDesktop = computeWorkspaceHash("desktop-tests", dir, { CI: "true" });

  assert.notEqual(baseDesktop, overrideDesktop);
  assert.notEqual(baseDesktop, browsersPathDesktop);
  assert.notEqual(baseDesktop, localAppDataDesktop);
  assert.notEqual(baseDesktop, programFilesDesktop);
  assert.notEqual(baseDesktop, programFilesX86Desktop);
  assert.notEqual(baseDesktop, ciDesktop);

  assert.equal(
    computeWorkspaceHash("rust", dir, {}),
    computeWorkspaceHash("rust", dir, {
      MACHINA_FIXTURES_BROWSER: "/custom/chromium",
      PLAYWRIGHT_BROWSERS_PATH: "/custom/ms-playwright",
      LOCALAPPDATA: "C:\\Users\\alt\\AppData\\Local",
      PROGRAMFILES: "D:\\Programs",
      "PROGRAMFILES(X86)": "D:\\Programs (x86)",
      CI: "true",
    }),
  );
});
