import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { resolveCiPaths } from "./resolve-ci-paths.mts";

test("toolsOnly mode resolves only tool and uv cache directories without invoking pnpm", () => {
  let calledPnpm = false;
  const outputs = resolveCiPaths({
    toolsOnly: true,
    homeDir: "/tmp/ci-home",
    resolvePnpmStore: () => {
      calledPnpm = true;
      return "/unused";
    },
  });
  assert.equal(calledPnpm, false);
  assert.deepEqual(outputs, {
    tools_dir: path.join("/tmp/ci-home", ".cache", "machina-ci-tools"),
    uv_cache_dir: path.join("/tmp/ci-home", ".cache", "machina-uv"),
  });
});

test("full mode resolves pnpm store, Playwright browser cache, tools, and uv cache paths", () => {
  const outputs = resolveCiPaths({
    toolsOnly: false,
    homeDir: "/tmp/ci-home",
    resolvePnpmStore: () => "/tmp/pnpm-store",
  });
  assert.equal(outputs.pnpm_store, "/tmp/pnpm-store");
  assert.equal(outputs.playwright_dir, path.join("/tmp/ci-home", ".cache", "machina-playwright"));
  assert.throws(
    () => resolveCiPaths({ toolsOnly: false, homeDir: "/tmp/ci-home", resolvePnpmStore: () => "" }),
    /empty output/,
  );
});
