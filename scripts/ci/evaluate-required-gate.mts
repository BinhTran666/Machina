import { appendFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

export const DEFAULT_REQUIRED_JOBS = [
  "ci-scope",
  "fast-checks",
  "verify",
  "dependencies",
  "security",
];

const VALID_MODES = new Set(["full", "docs-skills"]);

type GateContext = {
  ciMode?: string;
  eventName?: string;
  scopeReason?: string;
};

function validateScopeContext(context?: GateContext): string | null {
  if (!context) return null;
  const ciMode = context.ciMode ?? "";
  const eventName = context.eventName ?? "";
  if (!VALID_MODES.has(ciMode)) {
    return `Invalid or missing CI_MODE '${ciMode || "missing"}'`;
  }
  if (ciMode === "docs-skills" && eventName !== "pull_request") {
    return `Scoped docs-skills mode is forbidden on event '${eventName || "missing"}'`;
  }
  return null;
}

export function evaluateRequiredGate(
  needsJson: string,
  requiredJobs = DEFAULT_REQUIRED_JOBS,
  context?: GateContext,
) {
  if (!Array.isArray(requiredJobs) || requiredJobs.length === 0) {
    return {
      ok: false,
      reason: "REQUIRED_JOBS must list at least one required upstream job",
      rows: [],
      context,
    };
  }

  if (typeof needsJson !== "string" || !needsJson.trim()) {
    return {
      ok: false,
      reason: "NEEDS_JSON is empty or missing",
      rows: requiredJobs.map((job) => ({ job, result: "missing", ok: false })),
      context,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(needsJson);
  } catch (error) {
    return {
      ok: false,
      reason: `NEEDS_JSON could not be parsed: ${error instanceof Error ? error.message : String(error)}`,
      rows: requiredJobs.map((job) => ({ job, result: "unparsed", ok: false })),
      context,
    };
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return {
      ok: false,
      reason: "NEEDS_JSON must be a JSON object keyed by job id",
      rows: requiredJobs.map((job) => ({ job, result: "invalid", ok: false })),
      context,
    };
  }

  const needsRecord = parsed as Record<string, { result?: unknown } | null | undefined>;
  // Evaluate both the explicit required set and any extra upstream job wired into `needs`.
  const allJobs = [...new Set([...requiredJobs, ...Object.keys(needsRecord)])];
  const rows = [];
  const failures = [];
  for (const job of allJobs) {
    const record = Object.hasOwn(needsRecord, job) ? needsRecord[job] : undefined;
    const result =
      record && typeof record === "object" && typeof record.result === "string"
        ? record.result
        : "missing";
    const ok = result === "success";
    rows.push({ job, result, ok });
    if (!ok) failures.push(`${job}=${result}`);
  }

  const scopeError = validateScopeContext(context);
  if (scopeError) failures.push(scopeError);

  return {
    ok: failures.length === 0,
    reason:
      failures.length === 0
        ? `All ${allJobs.length} required jobs succeeded${context?.ciMode ? ` (mode=${context.ciMode})` : ""}.`
        : `Required CI gate failed: ${failures.join(", ")}`,
    rows,
    context,
  };
}

export function formatGateSummary(evaluation: ReturnType<typeof evaluateRequiredGate>) {
  const lines = [
    "## CI Required Gate",
    "",
    evaluation.ok
      ? `Status: **PASS** — ${evaluation.reason}`
      : `Status: **FAIL** — ${evaluation.reason}`,
  ];
  if (evaluation.context?.ciMode) {
    lines.push(
      `Scope: \`${evaluation.context.ciMode}\` on \`${evaluation.context.eventName || "unknown"}\`${evaluation.context.scopeReason ? ` (\`${evaluation.context.scopeReason}\`)` : ""}`,
    );
  }
  lines.push(
    "",
    "| Required job | Upstream result | Gate verdict |",
    "| --- | --- | --- |",
    ...evaluation.rows.map(
      (row) => `| \`${row.job}\` | \`${row.result}\` | ${row.ok ? "PASS" : "FAIL"} |`,
    ),
    "",
  );
  return lines.join("\n");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const requiredJobs =
    process.env.REQUIRED_JOBS !== undefined
      ? process.env.REQUIRED_JOBS.split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : DEFAULT_REQUIRED_JOBS;
  const evaluation = evaluateRequiredGate(process.env.NEEDS_JSON ?? "", requiredJobs, {
    ciMode: process.env.CI_MODE ?? "",
    eventName: process.env.GITHUB_EVENT_NAME ?? "",
    scopeReason: process.env.CI_SCOPE_REASON ?? "",
  });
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
