import assert from "node:assert/strict";
import test from "node:test";
import { weakenedLints } from "./quality-guard.mjs";

test("higher-priority exceptions cannot silently weaken denied groups", () => {
  const base = '[workspace.lints.clippy]\nall = {level="deny",priority=-1}\n';
  assert.deepEqual(weakenedLints(base, `${base}needless_return="allow"`), [
    "clippy::needless_return",
  ]);
  assert.deepEqual(weakenedLints(base, `${base}needless_return={level="warn",priority=-2}`), []);
  assert.deepEqual(weakenedLints(base, `${base}too_many_lines="warn"`), []);
  const safe = `${base}needless_return={level="allow",priority=-2}`;
  assert.deepEqual(weakenedLints(safe, safe.replace("-2", "0")), ["clippy::needless_return"]);
});

test("workspace safety levels can increase but must not regress", () => {
  const base =
    '[workspace.lints.rust]\nunsafe_code="forbid"\n[workspace.lints.clippy]\ntest_lint={ level="deny", priority=-1 }';
  assert.deepEqual(weakenedLints(base, base.replace("deny", "forbid")), []);
  assert.deepEqual(weakenedLints(base, '[workspace.lints.rust]\nunsafe_code="deny"'), [
    "unsafe_code",
    "clippy::test_lint",
  ]);
});
