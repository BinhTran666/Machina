import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { inspectJsTsSource, inspectRustSource, weakenedLints } from "./quality-guard.mjs";
const check = (source, file = "apps/desktop/tests/e2e/example.spec.ts") =>
  inspectJsTsSource(file, source).map((f) => f.rule);

test("unavailable review bases fail closed with an actionable diagnostic", () => {
  const sha = "f".repeat(40);
  const result = spawnSync(process.execPath, ["scripts/ci/quality-guard.mjs"], {
    encoding: "utf8",
    env: { ...process.env, REVIEW_BASE: sha },
  });
  assert.equal(result.status, 1);
  assert.ok(result.stderr.includes(`Cannot read Cargo.toml at REVIEW_BASE ${sha}`), result.stderr);
});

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

test("side-effect-free void cannot hide silent rejection", () => {
  for (const src of [
    "p.catch(()=>void 0)",
    "p.catch(()=>{return void 0})",
    "p.catch(()=>{void 0;})",
  ]) {
    assert.deepEqual(check(src), ["silent-error"]);
  }
  assert.deepEqual(check("p.catch(error=>void report(error))"), []);
});
test("transparent parentheses preserve cast and rejection checks", () => {
  for (const src of ["const x=<Value>(<unknown>a);", "const x=(a as unknown) as Value;"]) {
    assert.deepEqual(check(src, "apps/desktop/src/example.ts"), ["double-cast"]);
  }
  for (const src of ["p.catch((()=>{}))", "p.then(ok,(()=>{}))"]) {
    assert.deepEqual(check(src), ["silent-error"]);
  }
});
test("soft expectations enforce the same observations as regular expectations", () => {
  for (const factory of ["expect", "expect.soft"]) {
    assert.deepEqual(check(`${factory}(await row.count()).toBe(2)`), ["web-first"]);
    assert.deepEqual(check(`${factory}(true).toBe(true)`), ["vacuous-assertion"]);
    assert.deepEqual(check(`${factory}(row).toHaveCount(2)`), []);
  }
  assert.deepEqual(check("await expect.poll(()=>row.count()).toBe(2)"), []);
});
test("Node equality assertions observe either operand", () => {
  for (const call of ["assert.equal", "assert.strictEqual", "assert.deepEqual"]) {
    assert.deepEqual(check(`${call}(200,response.status)`), []);
    assert.deepEqual(check(`${call}(response.status,200)`), []);
    assert.deepEqual(check(`${call}(200,200)`), ["vacuous-assertion"]);
    assert.deepEqual(check(`${call}(status,status)`), ["vacuous-assertion"]);
  }
});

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
