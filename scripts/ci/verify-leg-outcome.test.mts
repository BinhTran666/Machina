import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { parseFullOutcomes, verifyLegOutcome } from "./verify-leg-outcome.mts";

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

test("rejects omitted expected keys, duplicate keys, malformed entries, and unknown keys or jobs", () => {
  // Exact manager repro: dependencies missing pnpm-audit
  const omitted = verifyLegOutcome({
    jobName: "dependencies",
    eventName: "pull_request",
    ciMode: "full",
    fullOutcomes: { "cargo-deny": "success" },
    scopedOutcome: "skipped",
  });
  assert.equal(omitted.ok, false);
  assert.match(omitted.reason, /pnpm-audit/);

  // Extra unknown key
  const extra = verifyLegOutcome({
    jobName: "verify",
    eventName: "pull_request",
    ciMode: "full",
    fullOutcomes: { "full-verify": "success", extra: "success" },
    scopedOutcome: "skipped",
  });
  assert.equal(extra.ok, false);
  assert.match(extra.reason, /extra/);

  // Unknown job name
  const badJob = verifyLegOutcome({
    jobName: "unknown-job",
    eventName: "pull_request",
    ciMode: "full",
    fullOutcomes: { "full-verify": "success" },
    scopedOutcome: "skipped",
  });
  assert.equal(badJob.ok, false);

  // Parser rejects duplicates, trailing commas, missing '=', empty keys/values
  for (const raw of [
    "",
    "cargo-deny=failure,cargo-deny=success,pnpm-audit=success",
    "cargo-deny=success,",
    "cargo-deny=success,pnpm-audit",
    "cargo-deny=,pnpm-audit=success",
    "=success",
  ]) {
    assert.equal(parseFullOutcomes(raw).ok, false, `Expected parse failure for '${raw}'`);
  }

  // CLI end-to-end repro fails non-zero
  const cli = spawnSync(process.execPath, ["scripts/ci/verify-leg-outcome.mts"], {
    env: {
      ...process.env,
      JOB_NAME: "dependencies",
      CI_MODE: "full",
      GITHUB_EVENT_NAME: "pull_request",
      FULL_STEP_OUTCOMES: "cargo-deny=success",
      SCOPED_STEP_OUTCOME: "skipped",
    },
    encoding: "utf8",
  });
  assert.notEqual(cli.status, 0);
});
