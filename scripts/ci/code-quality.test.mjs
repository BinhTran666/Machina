import assert from "node:assert/strict";
import test from "node:test";
import { inspectJsTsSource, inspectRustSource, weakenedLints } from "./quality-guard.mjs";
const check = (source, file = "apps/desktop/tests/e2e/example.spec.ts") =>
  inspectJsTsSource(file, source).map((f) => f.rule);

test("workspace deny and forbid levels, including new lint tables, cannot be suppressed", () => {
  const file = "crates/domain/src/lib.rs";
  assert.equal(
    inspectRustSource(file, '#[allow(clippy::wildcard_enum_match_arm, reason="legacy")]').length,
    1,
  );
  assert.equal(
    inspectRustSource(
      file,
      '#[expect(clippy::future_lint, reason="legacy")]',
      new Set(["clippy::future_lint"]),
    ).length,
    1,
  );
  assert.deepEqual(
    inspectRustSource(file, '#[allow(dead_code, reason="avoid clippy::panic")]'),
    [],
  );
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

test("browser expectations wait on the observable property", () => {
  for (const accessor of ["innerText", "count", "inputValue", "isEnabled", "getAttribute"]) {
    assert.deepEqual(check(`expect(await row.${accessor}()).toBe(value)`), ["web-first"]);
  }
  assert.deepEqual(
    check(
      "await expect(row).toHaveCount(2); await expect.poll(()=>row.count()).toBeGreaterThan(1);",
    ),
    [],
  );
});
test("rejects constant assertions and timer sleeps without rejecting explicit signals", () => {
  for (const source of [
    "expect(true).toBe(true)",
    "expect(result).toEqual(result)",
    "assert.equal(2,2)",
  ]) {
    assert.deepEqual(check(source), ["vacuous-assertion"]);
  }
  for (const source of [
    "await page.waitForTimeout(20)",
    "await new Promise(r=>setTimeout(r,50))",
  ]) {
    assert.deepEqual(check(source), ["test-sleep"]);
  }
  assert.deepEqual(
    check(
      "test.setTimeout(3000); await done; expect(out).toEqual(expected); vi.advanceTimersByTime(10);",
    ),
    [],
  );
});
test("production casts and rejection handlers need a real boundary or justification", () => {
  const file = "apps/desktop/src/model.ts";
  assert.deepEqual(check("const x = a as unknown as Value", file), ["double-cast"]);
  for (const source of [
    "job.catch(()=>undefined)",
    "job.catch(()=>{})",
    "try { run() } catch {}",
  ]) {
    assert.deepEqual(check(source, file), ["silent-error"]);
  }
  assert.deepEqual(
    check(
      "const value = input as const; job.catch(report); job.catch(()=>{ /* reason: cleanup cannot mask original failure */ });",
      file,
    ),
    [],
  );
});
