import test from "node:test";
import assert from "node:assert/strict";
import { discover, nodeSuites } from "./infra-tests.mts";

test("infrastructure test discovery includes nested suites and rejects empty runs", () => {
  assert.deepEqual(
    discover([
      "ci/deep/new.test.mts",
      "top.test.mts",
      "legacy.test.mjs",
      "prod.mts",
      "node_modules/x.test.mts",
    ]),
    ["ci/deep/new.test.mts", "top.test.mts"],
  );
  assert.throws(() => discover(["prod.mts", "legacy.test.mjs"]), /No infrastructure tests/);
});

test("TypeScript infrastructure tests are discovered and mapped to their owners", () => {
  assert.deepEqual(
    discover(["ci/deep/new.test.mts", "top.test.mts", "prod.mts", "node_modules/x.test.mts"]),
    ["ci/deep/new.test.mts", "top.test.mts"],
  );
  assert.deepEqual(
    nodeSuites(
      ["scripts/ci/b.mts", "scripts/ci/b.test.mts"],
      ["a.test.mts", "ci\\b.test.mts", "c.native.test.mts"],
    ),
    ["scripts/ci/b.test.mts"],
  );
});

test("script changes select adjacent suites once and broaden if ownership is unknown", () => {
  const files = ["a.test.mts", "ci\\b.test.mts", "c.native.test.mts"];
  assert.deepEqual(nodeSuites(["scripts/ci/b.mts", "scripts/ci/b.test.mts"], files), [
    "scripts/ci/b.test.mts",
  ]);
  for (const path of [
    "scripts/missing.mts",
    "scripts/deleted.test.mts",
    ".github/workflows/ci.yml",
  ]) {
    assert.deepEqual(nodeSuites(["scripts/a.mts", path], files), [
      "scripts/a.test.mts",
      "scripts/ci/b.test.mts",
    ]);
  }
});
