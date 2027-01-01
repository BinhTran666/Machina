import assert from "node:assert/strict";
import test from "node:test";
import { verifyLegOutcome } from "./verify-leg-outcome.mts";

test("full mode requires every full step to succeed and the scoped step to be skipped", () => {
  const pass = verifyLegOutcome({
    jobName: "verify",
    eventName: "pull_request",
    ciMode: "full",
    fullOutcomes: { "full-verify": "success" },
    scopedOutcome: "skipped",
  });
  assert.equal(pass.ok, true);

  const depsPass = verifyLegOutcome({
    jobName: "dependencies",
    eventName: "push",
    ciMode: "full",
    fullOutcomes: { "cargo-deny": "success", "pnpm-audit": "success" },
    scopedOutcome: "skipped",
  });
  assert.equal(depsPass.ok, true);
});

test("docs-skills mode passes only on pull_request when scoped step succeeds and full steps are skipped", () => {
  const pass = verifyLegOutcome({
    jobName: "verify",
    eventName: "pull_request",
    ciMode: "docs-skills",
    fullOutcomes: { "full-verify": "skipped" },
    scopedOutcome: "success",
  });
  assert.equal(pass.ok, true);

  for (const eventName of ["push", "merge_group", "workflow_dispatch", ""]) {
    const fail = verifyLegOutcome({
      jobName: "verify",
      eventName,
      ciMode: "docs-skills",
      fullOutcomes: { "full-verify": "skipped" },
      scopedOutcome: "success",
    });
    assert.equal(fail.ok, false, `Expected failure for scoped mode on ${eventName}`);
  }
});

test("unexpected skips, failures, missing outcomes, or invalid modes fail the leg", () => {
  const cases = [
    {
      jobName: "verify",
      eventName: "pull_request",
      ciMode: "full",
      fullOutcomes: { "full-verify": "skipped" },
      scopedOutcome: "skipped",
    },
    {
      jobName: "verify",
      eventName: "pull_request",
      ciMode: "full",
      fullOutcomes: { "full-verify": "failure" },
      scopedOutcome: "skipped",
    },
    {
      jobName: "dependencies",
      eventName: "pull_request",
      ciMode: "full",
      fullOutcomes: { "cargo-deny": "success", "pnpm-audit": "skipped" },
      scopedOutcome: "skipped",
    },
    {
      jobName: "verify",
      eventName: "pull_request",
      ciMode: "docs-skills",
      fullOutcomes: { "full-verify": "skipped" },
      scopedOutcome: "skipped",
    },
    {
      jobName: "verify",
      eventName: "pull_request",
      ciMode: "invalid-mode",
      fullOutcomes: { "full-verify": "success" },
      scopedOutcome: "skipped",
    },
    {
      jobName: "verify",
      eventName: "pull_request",
      ciMode: "",
      fullOutcomes: { "full-verify": "success" },
      scopedOutcome: "skipped",
    },
  ];
  for (const input of cases) {
    const result = verifyLegOutcome(input);
    assert.equal(result.ok, false, `Expected leg failure for ${JSON.stringify(input)}`);
  }
});
