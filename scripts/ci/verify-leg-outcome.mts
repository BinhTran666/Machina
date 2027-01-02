import { appendFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const VALID_MODES = new Set(["full", "docs-skills"]);
const STEP_ID_RE = /^[a-z0-9-]+$/;

export const EXPECTED_FULL_STEPS: Record<string, readonly string[]> = {
  verify: ["full-verify"],
  dependencies: ["cargo-deny", "pnpm-audit"],
};

export type LegVerificationInput = {
  jobName: string;
  matrixOs?: string;
  eventName: string;
  ciMode: string;
  fullOutcomes: Record<string, string>;
  scopedOutcome: string;
};

export function parseFullOutcomes(raw: string): {
  ok: boolean;
  outcomes: Record<string, string>;
  reason?: string;
} {
  if (!raw.trim()) {
    return { ok: false, outcomes: {}, reason: "FULL_STEP_OUTCOMES is empty or missing" };
  }
  const outcomes: Record<string, string> = {};
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) {
      return { ok: false, outcomes: {}, reason: "FULL_STEP_OUTCOMES contains an empty entry" };
    }
    const eq = trimmed.indexOf("=");
    if (eq <= 0 || eq === trimmed.length - 1) {
      return { ok: false, outcomes: {}, reason: `Malformed FULL_STEP_OUTCOMES entry '${trimmed}'` };
    }
    const key = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim();
    if (!STEP_ID_RE.test(key) || !value) {
      return { ok: false, outcomes: {}, reason: `Invalid FULL_STEP_OUTCOMES entry '${trimmed}'` };
    }
    if (Object.hasOwn(outcomes, key)) {
      return { ok: false, outcomes: {}, reason: `Duplicate FULL_STEP_OUTCOMES key '${key}'` };
    }
    outcomes[key] = value;
  }
  return { ok: true, outcomes };
}

function validateExpectedKeys(
  label: string,
  expectedKeys: readonly string[],
  fullOutcomes: Record<string, string>,
): string | null {
  const actualKeys = Object.keys(fullOutcomes);
  const missing = expectedKeys.filter((key) => !Object.hasOwn(fullOutcomes, key));
  const unknown = actualKeys.filter((key) => !expectedKeys.includes(key));
  if (missing.length > 0 || unknown.length > 0) {
    const parts = [];
    if (missing.length > 0) parts.push(`missing=${missing.join(",")}`);
    if (unknown.length > 0) parts.push(`unknown=${unknown.join(",")}`);
    return `${label} FULL_STEP_OUTCOMES key mismatch (${parts.join("; ")})`;
  }
  return null;
}

export function verifyLegOutcome(input: LegVerificationInput) {
  const { jobName, matrixOs, eventName, ciMode, fullOutcomes, scopedOutcome } = input;
  const label = matrixOs ? `${jobName} (${matrixOs})` : jobName;
  const expectedKeys = Object.hasOwn(EXPECTED_FULL_STEPS, jobName)
    ? EXPECTED_FULL_STEPS[jobName]
    : undefined;
  if (!expectedKeys) {
    return { ok: false, reason: `Unknown job name '${jobName || "missing"}'` };
  }
  const keyError = validateExpectedKeys(label, expectedKeys, fullOutcomes);
  if (keyError) return { ok: false, reason: keyError };
  if (!VALID_MODES.has(ciMode)) {
    return { ok: false, reason: `${label} received invalid CI_MODE='${ciMode || "missing"}'` };
  }
  if (ciMode === "docs-skills" && eventName !== "pull_request") {
    return {
      ok: false,
      reason: `${label} cannot run scoped docs-skills mode on event '${eventName || "missing"}'`,
    };
  }
  const expectedFull = ciMode === "docs-skills" ? "skipped" : "success";
  const expectedScoped = ciMode === "docs-skills" ? "success" : "skipped";
  const mismatches = expectedKeys
    .filter((key) => fullOutcomes[key] !== expectedFull)
    .map((key) => `${key}=${fullOutcomes[key] || "missing"}`);
  if (scopedOutcome !== expectedScoped) {
    mismatches.push(`scoped=${scopedOutcome || "missing"}`);
  }
  if (mismatches.length > 0) {
    return { ok: false, reason: `${label} ${ciMode} leg mismatch: ${mismatches.join(", ")}` };
  }
  return {
    ok: true,
    reason:
      ciMode === "docs-skills"
        ? `${label} verified in scoped docs-skills PR mode`
        : `${label} verified in full CI mode`,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const parsed = parseFullOutcomes(process.env.FULL_STEP_OUTCOMES ?? "");
  const verification = parsed.ok
    ? verifyLegOutcome({
        jobName: process.env.JOB_NAME ?? "",
        matrixOs: process.env.MATRIX_OS,
        eventName: process.env.GITHUB_EVENT_NAME ?? "",
        ciMode: process.env.CI_MODE ?? "",
        fullOutcomes: parsed.outcomes,
        scopedOutcome: process.env.SCOPED_STEP_OUTCOME ?? "",
      })
    : { ok: false, reason: parsed.reason ?? "Invalid FULL_STEP_OUTCOMES" };

  if (verification.ok) {
    console.log(verification.reason);
  } else {
    console.error(verification.reason);
    if (process.env.GITHUB_STEP_SUMMARY) {
      appendFileSync(
        process.env.GITHUB_STEP_SUMMARY,
        `## Leg Outcome Verification Failed\n\n- ${verification.reason}\n\n`,
      );
    }
    process.exitCode = 1;
  }
}
