import { appendFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const VALID_MODES = new Set(["full", "docs-skills"]);

export type LegVerificationInput = {
  jobName: string;
  eventName: string;
  ciMode: string;
  fullOutcomes: Record<string, string>;
  scopedOutcome: string;
};

export function verifyLegOutcome(input: LegVerificationInput) {
  const { jobName, eventName, ciMode, fullOutcomes, scopedOutcome } = input;
  const fullEntries = Object.entries(fullOutcomes);
  if (!jobName || fullEntries.length === 0) {
    return { ok: false, reason: "Missing job name or expected full-step outcomes" };
  }
  if (!VALID_MODES.has(ciMode)) {
    return {
      ok: false,
      reason: `${jobName} received invalid CI_MODE='${ciMode || "missing"}'`,
    };
  }
  if (ciMode === "docs-skills" && eventName !== "pull_request") {
    return {
      ok: false,
      reason: `${jobName} cannot run scoped docs-skills mode on event '${eventName || "missing"}'`,
    };
  }
  if (ciMode === "docs-skills") {
    const badFull = fullEntries
      .filter(([, outcome]) => outcome !== "skipped")
      .map(([step, outcome]) => `${step}=${outcome || "missing"}`);
    if (scopedOutcome !== "success" || badFull.length > 0) {
      return {
        ok: false,
        reason: `${jobName} scoped leg mismatch: scoped=${scopedOutcome || "missing"}${badFull.length ? `, unexpected full outcomes: ${badFull.join(", ")}` : ""}`,
      };
    }
    return { ok: true, reason: `${jobName} verified in scoped docs-skills PR mode` };
  }

  const badFull = fullEntries
    .filter(([, outcome]) => outcome !== "success")
    .map(([step, outcome]) => `${step}=${outcome || "missing"}`);
  if (badFull.length > 0 || scopedOutcome !== "skipped") {
    return {
      ok: false,
      reason:
        `${jobName} full leg mismatch: ${badFull.join(", ")}${scopedOutcome !== "skipped" ? ` scoped=${scopedOutcome || "missing"}` : ""}`.trim(),
    };
  }
  return { ok: true, reason: `${jobName} verified in full CI mode` };
}

function parseFullOutcomes(raw: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) return {};
    result[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
  }
  return result;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const jobName = process.env.JOB_NAME ?? "";
  const label = process.env.MATRIX_OS ? `${jobName} (${process.env.MATRIX_OS})` : jobName;
  const verification = verifyLegOutcome({
    jobName: label,
    eventName: process.env.GITHUB_EVENT_NAME ?? "",
    ciMode: process.env.CI_MODE ?? "",
    fullOutcomes: parseFullOutcomes(process.env.FULL_STEP_OUTCOMES ?? ""),
    scopedOutcome: process.env.SCOPED_STEP_OUTCOME ?? "",
  });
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
