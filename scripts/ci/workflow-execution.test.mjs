import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parse } from "yaml";
import { missingChecks } from "./workflow-execution.mjs";

const workflow = parse(readFileSync(".github/workflows/ci.yml", "utf8"));
test("every required check actually runs in its owning job", () => {
  assert.deepEqual(missingChecks(workflow.jobs, workflow.defaults), []);
});
test("inherited shell overrides cannot mask failing commands", () => {
  for (const scope of ["workflow", "job"]) {
    const copy = structuredClone(workflow);
    const owner = scope === "workflow" ? copy : copy.jobs["fast-checks"];
    owner.defaults = { run: { shell: "bash {0}" } };
    assert.ok(missingChecks(copy.jobs, copy.defaults).some((issue) => issue.includes("exec tsc")));
  }
});
test("echoed, conditional and error-tolerant verification steps do not count", () => {
  for (const mutation of [
    { run: "echo node scripts/ci/run-verify-ci.mjs" },
    { if: false },
    { "continue-on-error": true },
    { run: "exit 0\nnode scripts/ci/run-verify-ci.mjs" },
  ]) {
    const jobs = structuredClone(workflow.jobs);
    Object.assign(jobs.verify.steps.at(-1), mutation);
    assert.ok(missingChecks(jobs).some((check) => check.includes("run-verify-ci")));
  }
});
test("removing scanners, fast checks or the final decision breaks the contract", () => {
  for (const name of [
    "run-semgrep.mjs",
    "evaluate-required-gate.mjs",
    "exec tsc",
    "oxlint --deny-warnings",
    "infra-tests.mjs",
    "audit-policy.mjs",
  ]) {
    const jobs = structuredClone(workflow.jobs);
    for (const job of Object.values(jobs)) {
      job.steps = job.steps.filter((step) => !step.run?.includes(name));
    }
    assert.ok(missingChecks(jobs).some((check) => check.includes(name)));
  }
});
