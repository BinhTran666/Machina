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
  const result = evaluateRequiredGate(makeNeeds(), DEFAULT_REQUIRED_JOBS, {
    ciMode: "full",
    eventName: "push",
  });
  assert.equal(result.ok, true);
  assert.equal(result.rows.length, DEFAULT_REQUIRED_JOBS.length);
  assert.ok(result.rows.every((r) => r.ok && r.result === "success"));
  assert.match(formatGateSummary(result), /Status: \*\*PASS\*\*/);
});

test("docs-skills mode passes only on pull_request and fails on non-PR events or invalid modes", () => {
  const prScoped = evaluateRequiredGate(makeNeeds(), DEFAULT_REQUIRED_JOBS, {
    ciMode: "docs-skills",
    eventName: "pull_request",
    scopeReason: "docs-and-inert-skills-only",
  });
  assert.equal(prScoped.ok, true);
  assert.match(formatGateSummary(prScoped), /docs-skills/);

  for (const eventName of ["push", "merge_group", "workflow_dispatch", ""]) {
    const nonPrScoped = evaluateRequiredGate(makeNeeds(), DEFAULT_REQUIRED_JOBS, {
      ciMode: "docs-skills",
      eventName,
    });
    assert.equal(nonPrScoped.ok, false, `Expected failure for docs-skills on ${eventName}`);
  }

  for (const badMode of ["", "fast", "scoped", "unknown"]) {
    const invalid = evaluateRequiredGate(makeNeeds(), DEFAULT_REQUIRED_JOBS, {
      ciMode: badMode,
      eventName: "pull_request",
    });
    assert.equal(invalid.ok, false, `Expected failure for invalid ciMode '${badMode}'`);
  }
});

test("scoped PR still fails when verify, dependencies, ci-scope, fast-checks, or security is skipped", () => {
  for (const job of DEFAULT_REQUIRED_JOBS) {
    const result = evaluateRequiredGate(
      makeNeeds({ [job]: { result: "skipped" } }),
      DEFAULT_REQUIRED_JOBS,
      {
        ciMode: "docs-skills",
        eventName: "pull_request",
      },
    );
    assert.equal(result.ok, false, `Expected failure when ${job} is skipped`);
    assert.match(result.reason, new RegExp(`${job}=skipped`));
  }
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
