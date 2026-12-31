import test from "node:test";
import assert from "node:assert/strict";
import { discover } from "./infra-tests.mjs";

test("infrastructure test discovery includes nested suites and rejects empty runs", () => {
  assert.deepEqual(
    discover(["ci/deep/new.test.mjs", "top.test.mjs", "prod.mjs", "node_modules/x.test.mjs"]),
    ["ci/deep/new.test.mjs", "top.test.mjs"],
  );
  assert.throws(() => discover(["prod.mjs"]), /No infrastructure tests/);
});
