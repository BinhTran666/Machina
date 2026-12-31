import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const BLOCKING_SEVERITIES = new Set(["high", "critical"]);
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const HTTPS_URL_RE = /^https:\/\/[^\s]+$/;

type AuditError = {
  summary?: unknown;
  code?: unknown;
};

type AuditAdvisory = {
  github_advisory_id?: unknown;
  cves?: unknown;
  id?: unknown;
  module_name?: unknown;
  severity?: unknown;
  title?: unknown;
  patched_versions?: unknown;
};

type AuditReport = {
  error?: AuditError | null;
  metadata?: { vulnerabilities?: Record<string, unknown> } | null;
  advisories?: Record<string, unknown> | null;
};

type ExceptionEntry = {
  id?: unknown;
  ecosystem?: unknown;
  package?: unknown;
  severity?: unknown;
  reason?: unknown;
  owner?: unknown;
  trackingUrl?: unknown;
  expiresOn?: unknown;
};

function isValidIsoCalendarDate(value: unknown): value is string {
  if (typeof value !== "string" || !ISO_DATE_RE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) return false;
  return parsed.toISOString().slice(0, 10) === value;
}

export function validateExceptionsConfig(config: unknown, now = new Date()) {
  const errors: string[] = [];
  if (
    typeof config !== "object" ||
    config === null ||
    Array.isArray(config) ||
    !("exceptions" in config) ||
    !Array.isArray(config.exceptions)
  ) {
    return { ok: false, errors: ["security-exceptions.json must contain an 'exceptions' array"] };
  }
  const todayUtc = now.toISOString().slice(0, 10);
  for (const [index, rawEntry] of config.exceptions.entries()) {
    const label = `exceptions[${index}]`;
    if (typeof rawEntry !== "object" || rawEntry === null || Array.isArray(rawEntry)) {
      errors.push(`${label}: entry must be an object`);
      continue;
    }
    const entry = rawEntry as ExceptionEntry;
    for (const field of ["id", "ecosystem", "package", "severity", "reason", "owner"]) {
      if (typeof entry[field] !== "string" || entry[field].trim().length < 2) {
        errors.push(`${label}: missing or empty '${field}'`);
      }
    }
    for (const field of ["id", "ecosystem", "package", "severity"]) {
      const trimmed = typeof entry[field] === "string" ? entry[field].trim() : "";
      if (trimmed === "*" || trimmed.includes("*")) {
        errors.push(`${label}: blanket wildcard exceptions are forbidden (${field})`);
      }
    }
    if (typeof entry.trackingUrl !== "string" || !HTTPS_URL_RE.test(entry.trackingUrl)) {
      errors.push(`${label}: 'trackingUrl' must be an https:// tracking link`);
    }
    if (!isValidIsoCalendarDate(entry.expiresOn)) {
      errors.push(`${label}: 'expiresOn' must be a valid calendar ISO date (YYYY-MM-DD)`);
    } else if (entry.expiresOn < todayUtc) {
      errors.push(`${label} (${entry.id}): exception expired on ${entry.expiresOn}`);
    }
  }
  return { ok: errors.length === 0, errors };
}

function normalizeAdvisoryId(advisory: AuditAdvisory, fallbackKey: string) {
  if (typeof advisory.github_advisory_id === "string" && advisory.github_advisory_id.trim()) {
    return advisory.github_advisory_id.trim();
  }
  if (Array.isArray(advisory.cves) && advisory.cves.length > 0) {
    return String(advisory.cves[0]);
  }
  return String(advisory.id ?? fallbackKey);
}

export function evaluatePnpmAuditReport(
  rawJson: string,
  exceptionsConfig: unknown = { exceptions: [] },
  now = new Date(),
  rawStderr = "",
) {
  const stderrNote = rawStderr.trim() ? ` | stderr: ${rawStderr.trim().slice(0, 300)}` : "";
  const validation = validateExceptionsConfig(exceptionsConfig, now);
  if (!validation.ok) {
    return {
      status: "policy_violation",
      exitCode: 1,
      reason: `Invalid or expired security exception config: ${validation.errors.join("; ")}`,
      blocking: [],
      advisoryOnly: [],
      waived: [],
      counts: { critical: 0, high: 0, moderate: 0, low: 0, info: 0 },
    };
  }

  if (typeof rawJson !== "string" || !rawJson.trim()) {
    return {
      status: "scanner_error",
      exitCode: 2,
      reason: `pnpm audit returned empty output (scanner or registry unavailable)${stderrNote}`,
      blocking: [],
      advisoryOnly: [],
      waived: [],
      counts: { critical: 0, high: 0, moderate: 0, low: 0, info: 0 },
    };
  }

  let report: AuditReport;
  try {
    report = JSON.parse(rawJson) as AuditReport;
  } catch (error) {
    return {
      status: "scanner_error",
      exitCode: 2,
      reason: `pnpm audit JSON parse failed: ${error instanceof Error ? error.message : String(error)}${stderrNote}`,
      blocking: [],
      advisoryOnly: [],
      waived: [],
      counts: { critical: 0, high: 0, moderate: 0, low: 0, info: 0 },
    };
  }

  if (typeof report !== "object" || report === null || Array.isArray(report) || report.error) {
    const detail = report?.error?.summary ?? report?.error?.code ?? "unknown audit error";
    return {
      status: "scanner_error",
      exitCode: 2,
      reason: `pnpm audit scanner error: ${detail}${stderrNote}`,
      blocking: [],
      advisoryOnly: [],
      waived: [],
      counts: { critical: 0, high: 0, moderate: 0, low: 0, info: 0 },
    };
  }

  const rawCounts = report.metadata?.vulnerabilities;
  const validCounts =
    typeof rawCounts === "object" && rawCounts !== null && !Array.isArray(rawCounts);
  const advisories = report.advisories;
  const validAdvisories =
    typeof advisories === "object" && advisories !== null && !Array.isArray(advisories);
  if (!validCounts || !validAdvisories) {
    return {
      status: "scanner_error",
      exitCode: 2,
      reason:
        "pnpm audit payload is missing valid metadata.vulnerabilities or advisories object fields",
      blocking: [],
      advisoryOnly: [],
      waived: [],
      counts: { critical: 0, high: 0, moderate: 0, low: 0, info: 0 },
    };
  }

  const counts = {
    critical: Number(rawCounts?.critical ?? 0),
    high: Number(rawCounts?.high ?? 0),
    moderate: Number(rawCounts?.moderate ?? 0),
    low: Number(rawCounts?.low ?? 0),
    info: Number(rawCounts?.info ?? 0),
  };

  const exceptionEntries =
    typeof exceptionsConfig === "object" &&
    exceptionsConfig !== null &&
    !Array.isArray(exceptionsConfig) &&
    "exceptions" in exceptionsConfig &&
    Array.isArray(exceptionsConfig.exceptions)
      ? exceptionsConfig.exceptions
      : [];
  const npmExceptions = new Map(
    exceptionEntries
      .filter(
        (entry): entry is ExceptionEntry =>
          typeof entry === "object" && entry !== null && !Array.isArray(entry),
      )
      .filter(
        (entry) =>
          typeof entry.ecosystem === "string" && entry.ecosystem.trim().toLowerCase() === "npm",
      )
      .map((entry) => [`${String(entry.id).trim()}::${String(entry.package).trim()}`, entry]),
  );

  const blocking = [];
  const advisoryOnly = [];
  const waived = [];

  for (const [key, rawAdvisory] of Object.entries(advisories)) {
    if (typeof rawAdvisory !== "object" || rawAdvisory === null || Array.isArray(rawAdvisory)) {
      return {
        status: "scanner_error",
        exitCode: 2,
        reason: `pnpm audit advisory entry '${key}' is malformed`,
        blocking: [],
        advisoryOnly: [],
        waived: [],
        counts,
      };
    }
    const adv = rawAdvisory as AuditAdvisory;
    const id = normalizeAdvisoryId(adv, key);
    const pkg = String(adv.module_name ?? "unknown");
    const severity = String(adv.severity ?? "unknown").toLowerCase();
    const item = {
      id,
      package: pkg,
      severity,
      title: String(adv.title ?? "").replace(/\r?\n/g, " "),
      patchedVersions: String(adv.patched_versions || "None"),
    };

    if (BLOCKING_SEVERITIES.has(severity)) {
      const waiver = npmExceptions.get(`${id}::${pkg}`);
      if (
        waiver &&
        typeof waiver.severity === "string" &&
        waiver.severity.trim().toLowerCase() === severity
      ) {
        waived.push({ ...item, expiresOn: waiver.expiresOn, trackingUrl: waiver.trackingUrl });
      } else {
        blocking.push(item);
      }
    } else {
      advisoryOnly.push(item);
    }
  }

  // Catch count/advisory mismatch where metadata reports high/critical but advisories map is empty.
  if (blocking.length === 0 && waived.length === 0 && counts.high + counts.critical > 0) {
    return {
      status: "policy_violation",
      exitCode: 1,
      reason: `pnpm audit reported ${counts.critical} critical and ${counts.high} high vulnerabilities without matching advisory details`,
      blocking,
      advisoryOnly,
      waived,
      counts,
    };
  }

  if (blocking.length > 0) {
    return {
      status: "policy_violation",
      exitCode: 1,
      reason: `Found ${blocking.length} blocking high/critical JavaScript advisory finding(s)`,
      blocking,
      advisoryOnly,
      waived,
      counts,
    };
  }

  return {
    status: "pass",
    exitCode: 0,
    reason:
      advisoryOnly.length > 0
        ? `No blocking high/critical vulnerabilities (${advisoryOnly.length} non-blocking moderate/low advisory reported)`
        : "No known JavaScript dependency advisories reported",
    blocking,
    advisoryOnly,
    waived,
    counts,
  };
}

export function formatAuditSummary(evaluation: {
  status: string;
  exitCode: number;
  reason: string;
  counts: { critical: number; high: number; moderate: number; low: number; info: number };
  blocking: Array<{
    id: string;
    package: string;
    severity: string;
    title: string;
    patchedVersions: string;
  }>;
  waived: Array<{
    id: string;
    package: string;
    severity: string;
    title: string;
    patchedVersions: string;
    expiresOn?: unknown;
  }>;
  advisoryOnly: Array<{
    id: string;
    package: string;
    severity: string;
    title: string;
    patchedVersions: string;
  }>;
}) {
  const lines = [
    "## JavaScript Dependency Audit (pnpm)",
    "",
    `Verdict: **${evaluation.status.toUpperCase()}** — ${evaluation.reason}`,
    "",
    `Counts: critical=${evaluation.counts.critical}, high=${evaluation.counts.high}, moderate=${evaluation.counts.moderate}, low=${evaluation.counts.low}, info=${evaluation.counts.info}`,
    "",
  ];
  const allRows = [
    ...evaluation.blocking.map((item) => ({ ...item, action: "BLOCK" })),
    ...evaluation.waived.map((item) => ({ ...item, action: `WAIVED until ${item.expiresOn}` })),
    ...evaluation.advisoryOnly.map((item) => ({ ...item, action: "REPORT" })),
  ];
  if (allRows.length > 0) {
    lines.push("| Advisory | Package | Severity | Action | Patched | Title |");
    lines.push("| --- | --- | --- | --- | --- | --- |");
    for (const row of allRows) {
      const safeTitle = row.title.replaceAll("|", "\\|");
      const safePatched = row.patchedVersions.replaceAll("|", "\\|");
      lines.push(
        `| \`${row.id}\` | \`${row.package}\` | ${row.severity} | ${row.action} | ${safePatched} | ${safeTitle} |`,
      );
    }
    lines.push("");
  }
  return lines.join("\n");
}

function runAuditCli() {
  const exceptionsPath =
    process.env.MACHINA_SECURITY_EXCEPTIONS || ".github/security-exceptions.json";
  let exceptionsConfig;
  try {
    exceptionsConfig = JSON.parse(readFileSync(exceptionsPath, "utf8"));
  } catch (error) {
    const evalErr = {
      status: "policy_violation",
      exitCode: 1,
      reason: `Failed to load ${exceptionsPath}: ${error instanceof Error ? error.message : String(error)}`,
      blocking: [],
      advisoryOnly: [],
      waived: [],
      counts: { critical: 0, high: 0, moderate: 0, low: 0, info: 0 },
    };
    const summary = formatAuditSummary(evalErr);
    console.error(summary);
    if (process.env.GITHUB_STEP_SUMMARY) {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
    }
    process.exitCode = 1;
    return;
  }

  const windows = process.platform === "win32";
  const proc = spawnSync("corepack", ["pnpm", "audit", "--json"], {
    shell: windows,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });

  let evaluation;
  if (proc.error || proc.signal) {
    evaluation = {
      status: "scanner_error",
      exitCode: 2,
      reason: `Failed to execute pnpm audit: ${proc.error?.message ?? `terminated by ${proc.signal}`}`,
      blocking: [],
      advisoryOnly: [],
      waived: [],
      counts: { critical: 0, high: 0, moderate: 0, low: 0, info: 0 },
    };
  } else {
    evaluation = evaluatePnpmAuditReport(proc.stdout, exceptionsConfig, new Date(), proc.stderr);
  }

  const summary = formatAuditSummary(evaluation);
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
  if (process.argv.includes("--run")) {
    runAuditCli();
  } else {
    const exceptionsPath = process.argv[2] ?? ".github/security-exceptions.json";
    const config = JSON.parse(readFileSync(exceptionsPath, "utf8"));
    const result = validateExceptionsConfig(config);
    if (!result.ok) {
      console.error(result.errors.join("\n"));
      process.exitCode = 1;
    } else {
      console.log(`Security exception registry valid (${config.exceptions.length} entries)`);
    }
  }
}
