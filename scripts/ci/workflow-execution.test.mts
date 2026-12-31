import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parse } from "yaml";
import { missingChecks, type WorkflowDefaults, type WorkflowJob } from "./workflow-execution.mts";

const workflow = parse(readFileSync(".github/workflows/ci.yml", "utf8")) as {
  jobs: Record<string, WorkflowJob | undefined>;
  defaults?: WorkflowDefaults;
};
test("every required check actually runs in its owning job", () => {
  assert.deepEqual(missingChecks(workflow.jobs, workflow.defaults), []);
});
test("inherited shell overrides cannot mask failing commands", () => {
  for (const scope of ["workflow", "job"]) {
    const copy = structuredClone(workflow);
    const owner = scope === "workflow" ? copy : copy.jobs["fast-checks"];
    if (!owner) throw new Error("Missing fast-checks job");
    owner.defaults = { run: { shell: "bash {0}" } };
    assert.ok(missingChecks(copy.jobs, copy.defaults).some((issue) => issue.includes("exec tsc")));
  }
});
test("echoed, conditional and error-tolerant verification steps do not count", () => {
  for (const mutation of [
    { run: "echo node scripts/ci/run-verify-ci.mts" },
    { if: false },
    { "continue-on-error": true },
    { run: "exit 0\nnode scripts/ci/run-verify-ci.mts" },
  ]) {
    const jobs = structuredClone(workflow.jobs);
    const step = jobs.verify?.steps?.at(-1);
    if (!step) throw new Error("Missing verify step");
    Object.assign(step, mutation);
    assert.ok(missingChecks(jobs).some((check) => check.includes("run-verify-ci")));
  }
});
test("removing scanners, fast checks or the final decision breaks the contract", () => {
  for (const name of [
    "run-semgrep.mts",
    "evaluate-required-gate.mts",
    "exec tsc",
    "tsc -p tsconfig.scripts.json",
    "oxlint --deny-warnings",
    "infra-tests.mts",
    "audit-policy.mts",
  ]) {
    const jobs = structuredClone(workflow.jobs);
    for (const job of Object.values(jobs)) {
      if (job?.steps) job.steps = job.steps.filter((step) => !step.run?.includes(name));
    }
    assert.ok(missingChecks(jobs).some((check) => check.includes(name)));
  }
});
