import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { formatScopedJobSummary } from "./ci-scope-summary.mts";

test("formats accurate scoped summaries for verify matrix legs and dependencies", () => {
  const verifySummary = formatScopedJobSummary({
    jobName: "verify",
    matrixOs: "windows-2025",
    reason: "docs-and-inert-skills-only",
    changedCount: "3",
  });
  assert.match(verifySummary, /verify \(windows-2025\)/);
  assert.match(verifySummary, /docs-skills/);
  assert.match(verifySummary, /Native Rust\/Tauri builds/);
  assert.match(verifySummary, /Fast Checks \(Linux\)/);

  const depsSummary = formatScopedJobSummary({
    jobName: "dependencies",
    reason: "docs-and-inert-skills-only",
    changedCount: "1",
  });
  assert.match(depsSummary, /Scoped PR Check Summary \(dependencies\)/);
  assert.match(depsSummary, /cargo-deny/);
});

test("CLI refuses to run scoped summary outside pull_request docs-skills mode", () => {
  for (const env of [
    { GITHUB_EVENT_NAME: "push", CI_MODE: "docs-skills", JOB_NAME: "verify" },
    { GITHUB_EVENT_NAME: "pull_request", CI_MODE: "full", JOB_NAME: "verify" },
    { GITHUB_EVENT_NAME: "pull_request", CI_MODE: "docs-skills", JOB_NAME: "security" },
  ]) {
    const res = spawnSync(process.execPath, ["scripts/ci/ci-scope-summary.mts"], {
      env: { ...process.env, ...env },
      encoding: "utf8",
    });
    assert.notEqual(res.status, 0, `Expected nonzero exit for ${JSON.stringify(env)}`);
  }
});
