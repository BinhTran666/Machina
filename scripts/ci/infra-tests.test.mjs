import test from "node:test";
import assert from "node:assert/strict";
import { discover, nodeSuites } from "./infra-tests.mjs";

test("infrastructure test discovery includes nested suites and rejects empty runs", () => {
  assert.deepEqual(
    discover(["ci/deep/new.test.mjs", "top.test.mjs", "prod.mjs", "node_modules/x.test.mjs"]),
    ["ci/deep/new.test.mjs", "top.test.mjs"],
  );
  assert.throws(() => discover(["prod.mjs"]), /No infrastructure tests/);
});

test("script changes select adjacent suites once and broaden if ownership is unknown", () => {
  const files = ["a.test.mjs", "ci\\b.test.mjs", "c.native.test.mjs"];
  assert.deepEqual(nodeSuites(["scripts/ci/b.mjs", "scripts/ci/b.test.mjs"], files), [
    "scripts/ci/b.test.mjs",
  ]);
  for (const path of [
    "scripts/missing.mjs",
    "scripts/deleted.test.mjs",
    ".github/workflows/ci.yml",
  ]) {
    assert.deepEqual(nodeSuites(["scripts/a.mjs", path], files), [
      "scripts/a.test.mjs",
      "scripts/ci/b.test.mjs",
    ]);
  }
});
