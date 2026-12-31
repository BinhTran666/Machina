import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { collectSemgrepExplicitTargets } from "./semgrep-targets.mts";

const BLOCKING_SEVERITIES = new Set(["ERROR", "HIGH", "CRITICAL"]);

export function evaluateSemgrepReport(rawJson, procExitCode, rawStderr = "") {
  const stderrNote = rawStderr.trim() ? ` | stderr: ${rawStderr.trim().slice(0, 400)}` : "";
  if (typeof rawJson !== "string" || !rawJson.trim()) {
    return {
      status: "scanner_error",
      exitCode: 2,
      reason: `Semgrep returned empty output (process exit ${procExitCode})${stderrNote}`,
      errors: [],
      warnings: [],
      scanErrors: [],
    };
  }

  let payload;
  try {
    payload = JSON.parse(rawJson);
  } catch (error) {
    return {
      status: "scanner_error",
      exitCode: 2,
      reason: `Semgrep JSON parse failed: ${error instanceof Error ? error.message : String(error)}${stderrNote}`,
      errors: [],
      warnings: [],
      scanErrors: [],
    };
  }

  if (typeof payload !== "object" || payload === null || !Array.isArray(payload.results)) {
    return {
      status: "scanner_error",
      exitCode: 2,
      reason: `Semgrep JSON payload is missing a valid results array${stderrNote}`,
      errors: [],
      warnings: [],
      scanErrors: [],
    };
  }

  const scanErrors = Array.isArray(payload.errors) ? payload.errors : [];
  if (scanErrors.length > 0 || (procExitCode !== 0 && procExitCode !== 1)) {
    const details = scanErrors
      .slice(0, 5)
      .map((err) => err?.message ?? err?.long_msg ?? JSON.stringify(err))
      .join("; ");
    return {
      status: "scanner_error",
      exitCode: 2,
      reason: `Semgrep scanner error (exit ${procExitCode}, ${scanErrors.length} internal error(s))${details ? `: ${details}` : ""}${stderrNote}`,
      errors: [],
      warnings: [],
      scanErrors,
    };
  }

  if (payload.paths && Array.isArray(payload.paths.scanned) && payload.paths.scanned.length === 0) {
    return {
      status: "scanner_error",
      exitCode: 2,
      reason: "Semgrep scanned 0 files; verify .semgrepignore and target paths",
      errors: [],
      warnings: [],
      scanErrors,
    };
  }

  const errors = [];
  const warnings = [];
  for (const item of payload.results) {
    const severity = String(item.extra?.severity ?? "WARNING").toUpperCase();
    const record = {
      ruleId: String(item.check_id ?? "unknown")
        .split(".")
        .at(-1),
      path: String(item.path ?? "unknown").replaceAll("\\", "/"),
      line: Number(item.start?.line ?? 0),
      severity,
      message: String(item.extra?.message ?? "")
        .replace(/\s+/g, " ")
        .trim(),
    };
    if (BLOCKING_SEVERITIES.has(severity)) errors.push(record);
    else warnings.push(record);
  }

  if (errors.length > 0) {
    return {
      status: "policy_violation",
      exitCode: 1,
      reason: `Semgrep found ${errors.length} blocking security finding(s) and ${warnings.length} reporting-phase warning(s)`,
      errors,
      warnings,
      scanErrors,
    };
  }

  return {
    status: "pass",
    exitCode: 0,
    reason:
      warnings.length > 0
        ? `No blocking Semgrep findings (${warnings.length} reporting-phase warning(s) logged)`
        : "No Semgrep security findings reported",
    errors,
    warnings,
    scanErrors,
  };
}

export function formatSemgrepSummary(evaluation) {
  const lines = [
    "## Static Source Security Analysis (Semgrep Local OSS — `--metrics=off`)",
    "",
    `Verdict: **${evaluation.status.toUpperCase()}** — ${evaluation.reason}`,
    "",
  ];
  if (evaluation.scanErrors.length > 0) {
    lines.push("### Scanner Errors", "");
    for (const err of evaluation.scanErrors.slice(0, 10)) {
      lines.push(`- ${String(err?.message ?? err?.long_msg ?? JSON.stringify(err))}`);
    }
    lines.push("");
  }
  const rows = [...evaluation.errors, ...evaluation.warnings];
  if (rows.length > 0) {
    lines.push("| Severity | Rule | Location | Message |");
    lines.push("| --- | --- | --- | --- |");
    for (const row of rows) {
      lines.push(
        `| ${row.severity} | \`${row.ruleId}\` | \`${row.path}:${row.line}\` | ${row.message.replaceAll("|", "\\|")} |`,
      );
    }
    lines.push("");
  }
  return lines.join("\n");
}

export function buildSemgrepScanArgs(
  rulesFile = ".semgrep/machina.yml",
  explicitTargets = collectSemgrepExplicitTargets("scripts", "."),
) {
  return [
    "scan",
    "--config",
    rulesFile,
    "--metrics=off",
    "--disable-version-check",
    "--json",
    "--scan-unknown-extensions",
    ".",
    ...explicitTargets,
  ];
}

function runSemgrepCli() {
  const binary = process.env.SEMGREP_BIN ?? "semgrep";
  const rulesFile = process.env.SEMGREP_CONFIG ?? ".semgrep/machina.yml";
  const proc = spawnSync(binary, buildSemgrepScanArgs(rulesFile), {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });

  let evaluation;
  if (proc.error) {
    evaluation = {
      status: "scanner_error",
      exitCode: 2,
      reason: `Semgrep binary '${binary}' unavailable: ${proc.error.message}`,
      errors: [],
      warnings: [],
      scanErrors: [],
    };
  } else {
    evaluation = evaluateSemgrepReport(proc.stdout, proc.status ?? 2, proc.stderr ?? "");
  }

  const summary = formatSemgrepSummary(evaluation);
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
  }
  if (evaluation.exitCode !== 0) {
    console.error(evaluation.reason);
    process.exitCode = evaluation.exitCode;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runSemgrepCli();
}
