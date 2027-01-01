import { appendFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

export function formatScopedJobSummary(options: {
  jobName: string;
  matrixOs?: string;
  reason: string;
  changedCount: string;
}) {
  const { jobName, matrixOs, reason, changedCount } = options;
  const label = matrixOs && /^[a-z0-9.-]+$/i.test(matrixOs) ? `${jobName} (${matrixOs})` : jobName;
  const safeReason = /^[a-z0-9-]+$/.test(reason) ? reason : "docs-and-inert-skills-only";
  const safeCount = /^\d+$/.test(changedCount) ? changedCount : "0";
  const omitted =
    jobName === "verify"
      ? "Native Rust/Tauri builds, Clippy unwrap probe, cargo tests, and Playwright headless browser matrix"
      : "Rust `cargo-deny` audit and frozen `pnpm audit`";
  return [
    `## Scoped PR Check Summary (${label})`,
    "",
    "- Mode: **docs-skills** (`pull_request` only)",
    `- Reason: \`${safeReason}\` (${safeCount} changed path(s))`,
    "- Retained checks in this workflow: `Fast Checks (Linux)` (workflow policy, infrastructure guardrail tests, skills integrity, navigation links, quality guard, formatting, lint, TypeScript, Vitest), `Security Scanning (Linux)` (`actionlint`, `zizmor`, redacted `gitleaks`, local Semgrep), and `CI required`.",
    `- Omitted in this leg: ${omitted}.`,
    "- Required check name remains visible and verified by `verify-leg-outcome.mts`.",
    "",
  ].join("\n");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const eventName = process.env.GITHUB_EVENT_NAME ?? "";
  const ciMode = process.env.CI_MODE ?? "";
  const jobName = process.env.JOB_NAME ?? "";
  if (eventName !== "pull_request" || ciMode !== "docs-skills") {
    console.error(
      `Scoped summary refused: expected event=pull_request and mode=docs-skills, got event=${eventName || "missing"} mode=${ciMode || "missing"}`,
    );
    process.exitCode = 1;
  } else if (jobName !== "verify" && jobName !== "dependencies") {
    console.error(`Scoped summary refused: unexpected JOB_NAME '${jobName}'`);
    process.exitCode = 1;
  } else {
    const summary = formatScopedJobSummary({
      jobName,
      matrixOs: process.env.MATRIX_OS,
      reason: process.env.CI_SCOPE_REASON ?? "docs-and-inert-skills-only",
      changedCount: process.env.CI_CHANGED_COUNT ?? "0",
    });
    console.log(summary);
    if (process.env.GITHUB_STEP_SUMMARY) {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
    }
  }
}
