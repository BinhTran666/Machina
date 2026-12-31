import test from "node:test";
import assert from "node:assert/strict";
import { discover, nodeSuites } from "./infra-tests.mts";

test("infrastructure test discovery includes nested .mts suites and rejects empty runs", () => {
  assert.deepEqual(
    discover([
      "ci/deep/new.test.mts",
      "top.test.mts",
      "top.test.mts",
      "prod.mts",
      "node_modules/x.test.mts",
    ]),
    ["ci/deep/new.test.mts", "top.test.mts"],
  );
  assert.throws(() => discover(["prod.mts"]), /No infrastructure tests/);
  assert.throws(
    () => discover(["ci/native.native.test.mts"], { nodeOnly: true }),
    /No infrastructure tests/,
  );
});

test("script changes select adjacent .mts suites once and broaden if ownership is unknown", () => {
  const files = ["a.test.mts", "ci\\b.test.mts", "c.native.test.mts"];
  assert.deepEqual(nodeSuites(["scripts/ci/b.mts", "scripts/ci/b.test.mts"], files), [
    "scripts/ci/b.test.mts",
  ]);
  assert.deepEqual(nodeSuites(["scripts/a.mts", "scripts/a.mts"], files), ["scripts/a.test.mts"]);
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
