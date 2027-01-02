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
    { if: "needs.ci-scope.outputs.mode == 'full'" },
    { if: "needs.ci-scope.outputs.mode != 'docs-skills'" },
    { "continue-on-error": true },
    { run: "exit 0\nnode scripts/ci/run-verify-ci.mts" },
  ]) {
    const jobs = structuredClone(workflow.jobs);
    const step = jobs.verify?.steps?.find((s) => s.run?.includes("run-verify-ci.mts"));
    if (!step) throw new Error("Missing verify step");
    Object.assign(step, mutation);
    assert.ok(missingChecks(jobs).some((check) => check.includes("run-verify-ci")));
  }
});
test("weakening ci-scope, job-level guards, leg outcome checks, or gate scope inputs fails", () => {
  // 1. Job-level if on verify or dependencies must fail
  for (const jobName of ["verify", "dependencies"]) {
    const jobs = structuredClone(workflow.jobs);
    const job = jobs[jobName];
    if (!job) throw new Error(`Missing ${jobName} job`);
    job.if = "needs.ci-scope.outputs.mode != 'docs-skills'";
    assert.ok(
      missingChecks(jobs).some((issue) => issue.includes(jobName)),
      `Expected job-level if failure for ${jobName}`,
    );
  }

  // 2. Removing verify-leg-outcome.mts or making it conditional must fail
  for (const jobName of ["verify", "dependencies"]) {
    const jobs = structuredClone(workflow.jobs);
    const step = jobs[jobName]?.steps?.find((s) => s.run?.includes("verify-leg-outcome.mts"));
    if (!step) throw new Error(`Missing verify-leg-outcome step in ${jobName}`);
    step.if = "needs.ci-scope.outputs.mode == 'full'";
    assert.ok(
      missingChecks(jobs).some((issue) => issue.includes("verify-leg-outcome")),
      `Expected conditional leg verification failure for ${jobName}`,
    );
  }

  // 3. Running PR classifier instead of trusted base classifier must fail
  {
    const jobs = structuredClone(workflow.jobs);
    const step = jobs["ci-scope"]?.steps?.find((s) => s.run?.includes("ci-scope.mts"));
    if (!step?.run) throw new Error("Missing ci-scope classify step");
    step.run = step.run.replaceAll("${CI_BASE_DIR}", "pr");
    assert.ok(
      missingChecks(jobs).some((issue) => issue.includes("ci-scope")),
      "Expected failure when ci-scope runs untrusted PR script",
    );
  }

  // 4. Removing CI_MODE or GITHUB_EVENT_NAME from ci-required must fail
  for (const envKey of ["CI_MODE", "GITHUB_EVENT_NAME"]) {
    const jobs = structuredClone(workflow.jobs);
    const step = jobs["ci-required"]?.steps?.find((s) =>
      s.run?.includes("evaluate-required-gate.mts"),
    );
    if (!step?.env) throw new Error("Missing ci-required gate env");
    delete step.env[envKey];
    assert.ok(
      missingChecks(jobs).some((issue) => issue.includes(envKey)),
      `Expected failure when ci-required omits ${envKey}`,
    );
  }

  // 5. Weakening dependencies cargo-deny or audit-policy guard fails
  {
    const jobs = structuredClone(workflow.jobs);
    const deny = jobs.dependencies?.steps?.find((s) =>
      s.uses?.startsWith("EmbarkStudios/cargo-deny-action@"),
    );
    if (!deny) throw new Error("Missing cargo-deny step");
    deny.if = "needs.ci-scope.outputs.mode == 'full'";
    assert.ok(
      missingChecks(jobs).some((issue) => issue.includes("cargo-deny")),
      "Expected failure when cargo-deny guard fails open",
    );
  }

  // 6. Omitting pnpm-audit outcome or scoped outcome from leg verification env fails
  {
    const jobs = structuredClone(workflow.jobs);
    const legStep = jobs.dependencies?.steps?.find((s) =>
      s.run?.includes("verify-leg-outcome.mts"),
    );
    if (!legStep?.env) throw new Error("Missing dependencies leg verification env");
    legStep.env.FULL_STEP_OUTCOMES = "cargo-deny=${{ steps.cargo-deny.outcome }}";
    assert.ok(
      missingChecks(jobs).some((issue) => issue.includes("pnpm-audit")),
      "Expected failure when dependencies omits pnpm-audit from FULL_STEP_OUTCOMES",
    );
  }
  {
    const jobs = structuredClone(workflow.jobs);
    const legStep = jobs.verify?.steps?.find((s) => s.run?.includes("verify-leg-outcome.mts"));
    if (!legStep?.env) throw new Error("Missing verify leg verification env");
    delete legStep.env.SCOPED_STEP_OUTCOME;
    assert.ok(
      missingChecks(jobs).some((issue) => issue.includes("SCOPED_STEP_OUTCOME")),
      "Expected failure when verify omits SCOPED_STEP_OUTCOME",
    );
  }
  {
    const jobs = structuredClone(workflow.jobs);
    const auditStep = jobs.dependencies?.steps?.find((s) => s.run?.includes("audit-policy.mts"));
    if (!auditStep) throw new Error("Missing audit-policy step");
    auditStep.id = "wrong-id";
    assert.ok(
      missingChecks(jobs).some((issue) => issue.includes("pnpm-audit")),
      "Expected failure when audit-policy step id mismatches outcome wiring",
    );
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

test("CI scope exports come directly from the trusted classifier", () => {
  for (const [name, replacement] of [
    ["changed_count", "0"],
    ["mode", "docs-skills"],
    ["mode", "steps.classify.outputs.mode"],
    ["reason", "${{ steps.other.outputs.reason }}"],
  ] as const) {
    const jobs = structuredClone(workflow.jobs);
    const outputs = jobs["ci-scope"]?.outputs;
    assert.ok(outputs);
    outputs[name] = replacement;
    assert.ok(
      missingChecks(jobs).some((issue) => issue.includes("ci-scope")),
      replacement,
    );
  }
});
