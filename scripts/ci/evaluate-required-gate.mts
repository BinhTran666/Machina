import { appendFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

export const DEFAULT_REQUIRED_JOBS = ["fast-checks", "verify", "dependencies", "security"];

export function evaluateRequiredGate(needsJson, requiredJobs = DEFAULT_REQUIRED_JOBS) {
  if (!Array.isArray(requiredJobs) || requiredJobs.length === 0) {
    return {
      ok: false,
      reason: "REQUIRED_JOBS must list at least one required upstream job",
      rows: [],
    };
  }

  if (typeof needsJson !== "string" || !needsJson.trim()) {
    return {
      ok: false,
      reason: "NEEDS_JSON is empty or missing",
      rows: requiredJobs.map((job) => ({ job, result: "missing", ok: false })),
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(needsJson);
  } catch (error) {
    return {
      ok: false,
      reason: `NEEDS_JSON could not be parsed: ${error instanceof Error ? error.message : String(error)}`,
      rows: requiredJobs.map((job) => ({ job, result: "unparsed", ok: false })),
    };
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return {
      ok: false,
      reason: "NEEDS_JSON must be a JSON object keyed by job id",
      rows: requiredJobs.map((job) => ({ job, result: "invalid", ok: false })),
    };
  }

  // Evaluate both the explicit required set and any extra upstream job wired into `needs`.
  const allJobs = [...new Set([...requiredJobs, ...Object.keys(parsed)])];
  const rows = [];
  const failures = [];
  for (const job of allJobs) {
    const record = Object.hasOwn(parsed, job) ? parsed[job] : undefined;
    const result =
      record && typeof record === "object" && typeof record.result === "string"
        ? record.result
        : "missing";
    const ok = result === "success";
    rows.push({ job, result, ok });
    if (!ok) failures.push(`${job}=${result}`);
  }

  return {
    ok: failures.length === 0,
    reason:
      failures.length === 0
        ? `All ${allJobs.length} required jobs succeeded.`
        : `Required CI gate failed: ${failures.join(", ")}`,
    rows,
  };
}

export function formatGateSummary(evaluation) {
  const lines = [
    "## CI Required Gate",
    "",
    evaluation.ok
      ? `Status: **PASS** — ${evaluation.reason}`
      : `Status: **FAIL** — ${evaluation.reason}`,
    "",
    "| Required job | Upstream result | Gate verdict |",
    "| --- | --- | --- |",
    ...evaluation.rows.map(
      (row) => `| \`${row.job}\` | \`${row.result}\` | ${row.ok ? "PASS" : "FAIL"} |`,
    ),
    "",
  ];
  return lines.join("\n");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const requiredJobs =
    process.env.REQUIRED_JOBS !== undefined
      ? process.env.REQUIRED_JOBS.split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : DEFAULT_REQUIRED_JOBS;
  const evaluation = evaluateRequiredGate(process.env.NEEDS_JSON ?? "", requiredJobs);
  const summary = formatGateSummary(evaluation);
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
  }
  if (!evaluation.ok) {
    console.error(evaluation.reason);
    process.exitCode = 1;
  }
}
