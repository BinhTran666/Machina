import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_REQUIRED_JOBS,
  evaluateRequiredGate,
  formatGateSummary,
} from "./evaluate-required-gate.mts";

function makeNeeds(overrides: Record<string, unknown> = {}) {
  const base: Record<string, { result: string }> = {};
  for (const job of DEFAULT_REQUIRED_JOBS) {
    base[job] = { result: "success" };
  }
  return JSON.stringify({ ...base, ...overrides });
}

test("passes only when every required job explicitly reports success", () => {
  const result = evaluateRequiredGate(makeNeeds());
  assert.equal(result.ok, true);
  assert.equal(result.rows.length, DEFAULT_REQUIRED_JOBS.length);
  assert.ok(result.rows.every((r) => r.ok && r.result === "success"));
  assert.match(formatGateSummary(result), /Status: \*\*PASS\*\*/);
});

test("fails when any required job reports failure, skipped, cancelled, null, or absent", () => {
  const cases: [string, unknown, RegExp][] = [
    ["verify", { result: "failure" }, /verify=failure/],
    ["security", { result: "skipped" }, /security=skipped/],
    ["fast-checks", { result: "cancelled" }, /fast-checks=cancelled/],
    ["verify", null, /verify=missing/],
  ];
  for (const [key, value, expected] of cases) {
    const result = evaluateRequiredGate(makeNeeds({ [key]: value }));
    assert.equal(result.ok, false);
    assert.match(result.reason, expected);
  }

  const parsed = JSON.parse(makeNeeds());
  delete parsed.dependencies;
  const missing = evaluateRequiredGate(JSON.stringify(parsed));
  assert.equal(missing.ok, false);
  assert.match(missing.reason, /dependencies=missing/);
});

test("fails when an extra upstream job wired into needs does not succeed", () => {
  const result = evaluateRequiredGate(makeNeeds({ "extra-smoke": { result: "failure" } }));
  assert.equal(result.ok, false);
  assert.match(result.reason, /extra-smoke=failure/);
});

test("fails closed on empty requiredJobs list or empty/malformed/non-object NEEDS_JSON", () => {
  assert.equal(evaluateRequiredGate(makeNeeds(), []).ok, false);
  for (const bad of ["", "{bad-json", "[]", "null"]) {
    const result = evaluateRequiredGate(bad);
    assert.equal(result.ok, false);
  }
});
