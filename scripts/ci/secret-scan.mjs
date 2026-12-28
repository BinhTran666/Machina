import { execFileSync, spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const ZERO_SHA = "0000000000000000000000000000000000000000";
const LEAKS_EXIT_CODE = 3;

const SECRET_RULES = [
  {
    id: "machina-github-token",
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{82})\b/,
  },
  {
    id: "machina-linear-api-key",
    pattern: /\blin_api_[A-Za-z0-9]{32,64}\b/,
  },
  {
    id: "machina-azdo-pat-assignment",
    pattern:
      /(?:AZURE_DEVOPS_EXT_PAT|AZDO_PAT|AZURE_DEVOPS_TOKEN)\s*[:=]\s*["'][A-Za-z0-9_\-/+=]{20,}["']/i,
  },
  {
    id: "machina-ai-provider-key",
    pattern: /\b(?:sk-ant-api\d{2}-[A-Za-z0-9_-]{30,}|sk-proj-[A-Za-z0-9_-]{32,})\b/,
  },
  {
    id: "private-key-header",
    pattern: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
  },
];

// Dynamically build synthetic tokens so no literal secret pattern lives in committed source.
export function buildSyntheticSecretSample() {
  const ghToken = `${"ghp"}_${"A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"}`;
  const linearKey = `${"lin"}_${"api"}_${"0123456789abcdef0123456789abcdef"}`;
  return {
    ghToken,
    linearKey,
    content: [
      "# Synthetic negative fixture (generated at runtime)",
      `TOKEN=${ghToken}`,
      `LINEAR=${linearKey}`,
    ].join("\n"),
  };
}

export function scanContentForSecrets(file, content) {
  const findings = [];
  const lines = content.replaceAll("\r\n", "\n").split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    for (const rule of SECRET_RULES) {
      if (rule.pattern.test(lines[i])) {
        findings.push({
          file,
          line: i + 1,
          rule: rule.id,
          redacted: "<redacted>",
        });
      }
    }
  }
  return findings;
}

export function evaluateGitleaksJsonReport(rawJson, forbiddenSecrets = []) {
  if (typeof rawJson !== "string" || !rawJson.trim()) {
    return {
      ok: false,
      exitCode: 2,
      reason: "Gitleaks JSON report is empty",
      findings: [],
    };
  }
  for (const secret of forbiddenSecrets) {
    if (secret && rawJson.includes(secret)) {
      return {
        ok: false,
        exitCode: 1,
        reason: "Gitleaks JSON report leaked an unredacted secret value",
        findings: [],
      };
    }
  }
  let parsed;
  try {
    parsed = JSON.parse(rawJson);
  } catch (error) {
    return {
      ok: false,
      exitCode: 2,
      reason: `Gitleaks JSON report parse failed: ${error instanceof Error ? error.message : String(error)}`,
      findings: [],
    };
  }
  if (!Array.isArray(parsed)) {
    return {
      ok: false,
      exitCode: 2,
      reason: "Gitleaks JSON report must be an array",
      findings: [],
    };
  }
  // Extract strictly non-secret metadata only (never Secret or Match fields).
  const findings = parsed.map((item) => ({
    ruleId: String(item?.RuleID ?? "unknown"),
    file: String(item?.File ?? "unknown").replaceAll("\\", "/"),
    line: Number(item?.StartLine ?? 0),
    commit: String(item?.Commit ?? "").slice(0, 12),
  }));
  return { ok: true, exitCode: 0, reason: "", findings };
}

export function checkBinaryAvailability(binary = "gitleaks") {
  const probe = spawnSync(binary, ["version"], { encoding: "utf8" });
  if (probe.error) {
    return {
      available: false,
      version: null,
      error: probe.error.message,
    };
  }
  if (probe.status !== 0) {
    return {
      available: false,
      version: null,
      error: (probe.stderr || probe.stdout || `exit ${probe.status}`).trim(),
    };
  }
  return {
    available: true,
    version: probe.stdout.trim(),
    error: null,
  };
}

export function verifyGitleaksPolicy({
  binary = "gitleaks",
  configPath = ".gitleaks.toml",
  requireBinary = false,
} = {}) {
  const sample = buildSyntheticSecretSample();
  const localHit = scanContentForSecrets("synthetic-secret.env", sample.content);
  if (localHit.length < 2) {
    return {
      ok: false,
      exitCode: 1,
      reason: "Local fallback secret rules failed to detect synthetic tokens",
    };
  }
  const cleanHit = scanContentForSecrets("clean.ts", 'export const label = "Machina";\n');
  if (cleanHit.length !== 0) {
    return {
      ok: false,
      exitCode: 1,
      reason: "Local fallback secret rules produced a false positive on clean source",
    };
  }

  const probe = checkBinaryAvailability(binary);
  if (!probe.available) {
    if (requireBinary) {
      return {
        ok: false,
        exitCode: 2,
        reason: `Required secret scanner '${binary}' is unavailable: ${probe.error}`,
      };
    }
    return {
      ok: true,
      exitCode: 0,
      mode: "local-fallback",
      reason: `Local fallback secret policy verified (${localHit.length} synthetic findings redacted); external '${binary}' binary not installed`,
    };
  }

  const tempDir = mkdtempSync(path.join(tmpdir(), "machina-gitleaks-probe-"));
  const cleanDir = mkdtempSync(path.join(tmpdir(), "machina-gitleaks-clean-"));
  const reportDir = mkdtempSync(path.join(tmpdir(), "machina-gitleaks-report-"));
  try {
    writeFileSync(path.join(tempDir, "dirty.env"), sample.content);
    writeFileSync(path.join(cleanDir, "clean.txt"), "Machina clean fixture\n");
    const dirtyReportPath = path.join(reportDir, "dirty.json");
    const cleanReportPath = path.join(reportDir, "clean.json");

    const dirtyRun = spawnSync(
      binary,
      [
        "dir",
        "--no-banner",
        "--redact",
        "--exit-code",
        String(LEAKS_EXIT_CODE),
        "--report-format",
        "json",
        "--report-path",
        dirtyReportPath,
        "--config",
        path.resolve(configPath),
        tempDir,
      ],
      { encoding: "utf8" },
    );
    if (dirtyRun.status === 0) {
      return {
        ok: false,
        exitCode: 1,
        reason: "gitleaks failed to detect synthetic secret fixture",
      };
    }
    if (dirtyRun.status !== LEAKS_EXIT_CODE) {
      return {
        ok: false,
        exitCode: 2,
        reason: `gitleaks scanner error during synthetic probe (exit ${dirtyRun.status}): ${(dirtyRun.stderr || dirtyRun.stdout).trim()}`,
      };
    }

    const combined = `${dirtyRun.stdout ?? ""}\n${dirtyRun.stderr ?? ""}`;
    if (combined.includes(sample.ghToken) || combined.includes(sample.linearKey)) {
      return {
        ok: false,
        exitCode: 1,
        reason: "gitleaks leaked an unredacted synthetic secret into command output",
      };
    }
    if (!existsSync(dirtyReportPath)) {
      return {
        ok: false,
        exitCode: 2,
        reason: "gitleaks did not produce expected JSON report during synthetic probe",
      };
    }

    const evaluated = evaluateGitleaksJsonReport(readFileSync(dirtyReportPath, "utf8"), [
      sample.ghToken,
      sample.linearKey,
    ]);
    if (!evaluated.ok) return evaluated;
    const ruleIds = new Set(evaluated.findings.map((f) => f.ruleId));
    if (!ruleIds.has("machina-github-token") || !ruleIds.has("machina-linear-api-key")) {
      return {
        ok: false,
        exitCode: 1,
        reason: `gitleaks synthetic probe missed expected Machina rules (got: ${[...ruleIds].join(", ") || "none"})`,
      };
    }

    const cleanRun = spawnSync(
      binary,
      [
        "dir",
        "--no-banner",
        "--redact",
        "--exit-code",
        String(LEAKS_EXIT_CODE),
        "--report-format",
        "json",
        "--report-path",
        cleanReportPath,
        "--config",
        path.resolve(configPath),
        cleanDir,
      ],
      { encoding: "utf8" },
    );
    if (cleanRun.status === LEAKS_EXIT_CODE) {
      return {
        ok: false,
        exitCode: 1,
        reason: "gitleaks reported a false positive on the clean fixture",
      };
    }
    if (cleanRun.status !== 0) {
      return {
        ok: false,
        exitCode: 2,
        reason: `gitleaks scanner error on clean fixture (exit ${cleanRun.status}): ${(cleanRun.stderr || cleanRun.stdout).trim()}`,
      };
    }
    return {
      ok: true,
      exitCode: 0,
      mode: "gitleaks",
      reason: `gitleaks ${probe.version} verified against synthetic secret and clean fixtures (JSON report redaction confirmed)`,
    };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
    rmSync(cleanDir, { recursive: true, force: true });
    rmSync(reportDir, { recursive: true, force: true });
  }
}

function commitExists(sha) {
  if (!sha || sha === ZERO_SHA || !/^[0-9a-f]{7,40}$/i.test(sha)) return false;
  try {
    execFileSync("git", ["cat-file", "-e", `${sha}^{commit}`], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

export function runRepositoryScan({ binary, configPath, fullHistory }) {
  const probe = checkBinaryAvailability(binary);
  if (!probe.available) {
    const message = `Secret scanner '${binary}' unavailable (${probe.error}); cannot certify clean scan`;
    console.error(message);
    return { ok: false, exitCode: 2, reason: message };
  }

  const reportDir = mkdtempSync(path.join(tmpdir(), "machina-gitleaks-repo-"));
  const reportPath = path.join(reportDir, "report.json");
  try {
    const args = [
      "git",
      "--no-banner",
      "--redact",
      "--exit-code",
      String(LEAKS_EXIT_CODE),
      "--report-format",
      "json",
      "--report-path",
      reportPath,
      "--config",
      path.resolve(configPath),
    ];
    const baseSha = process.env.SCAN_BASE_SHA ?? "";
    const headSha = process.env.SCAN_HEAD_SHA ?? "HEAD";
    let scopeLabel = "full history";

    if (!fullHistory && commitExists(baseSha) && commitExists(headSha)) {
      args.push(`--log-opts=${baseSha}..${headSha}`);
      scopeLabel = `commit range ${baseSha.slice(0, 8)}..${headSha.slice(0, 8)}`;
    }
    args.push(".");

    const result = spawnSync(binary, args, { encoding: "utf8" });
    if (result.error) {
      const msg = `gitleaks execution error: ${result.error.message}`;
      console.error(msg);
      return { ok: false, exitCode: 2, reason: msg };
    }

    if (result.status === 0) {
      const summary = [
        "## Secret Scanning (Gitleaks)",
        "",
        `Verdict: **PASS** (scanner \`${probe.version}\`, scope: ${scopeLabel}, redaction enabled)`,
        "",
      ].join("\n");
      console.log(summary);
      if (process.env.GITHUB_STEP_SUMMARY) {
        appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
      }
      return { ok: true, exitCode: 0, reason: "Clean scan" };
    }

    if (result.status === LEAKS_EXIT_CODE) {
      const evaluated = existsSync(reportPath)
        ? evaluateGitleaksJsonReport(readFileSync(reportPath, "utf8"))
        : { ok: false, exitCode: 2, reason: "Missing JSON report on leak exit", findings: [] };
      if (!evaluated.ok) {
        console.error(evaluated.reason);
        return evaluated;
      }
      const lines = [
        "## Secret Scanning (Gitleaks)",
        "",
        `Verdict: **FAIL** — ${evaluated.findings.length} potential secret(s) detected (scope: ${scopeLabel}, values redacted)`,
        "",
        "| Rule | File | Line | Commit |",
        "| --- | --- | --- | --- |",
        ...evaluated.findings.map(
          (f) => `| \`${f.ruleId}\` | \`${f.file}\` | ${f.line} | \`${f.commit || "-"}\` |`,
        ),
        "",
      ];
      const summary = lines.join("\n");
      console.error(summary);
      if (process.env.GITHUB_STEP_SUMMARY) {
        appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
      }
      return { ok: false, exitCode: 1, reason: `Detected ${evaluated.findings.length} secret(s)` };
    }

    const msg = `gitleaks scanner error (exit ${result.status ?? "unknown"}): ${(result.stderr || result.stdout).trim()}`;
    console.error(msg);
    if (process.env.GITHUB_STEP_SUMMARY) {
      appendFileSync(
        process.env.GITHUB_STEP_SUMMARY,
        `## Secret Scanning (Gitleaks)\n\nVerdict: **SCANNER_ERROR** — ${msg}\n\n`,
      );
    }
    return { ok: false, exitCode: 2, reason: msg };
  } finally {
    rmSync(reportDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const binary = process.env.GITLEAKS_BIN ?? "gitleaks";
  const configPath = process.env.GITLEAKS_CONFIG ?? ".gitleaks.toml";
  const requireBinary = process.argv.includes("--require-binary");
  const fullHistory = process.argv.includes("--full-history");

  if (process.argv.includes("--verify-policy")) {
    const verdict = verifyGitleaksPolicy({ binary, configPath, requireBinary });
    if (verdict.ok) {
      console.log(verdict.reason);
    } else {
      console.error(verdict.reason);
      process.exitCode = verdict.exitCode;
    }
  } else if (process.argv.includes("--run")) {
    const policy = verifyGitleaksPolicy({ binary, configPath, requireBinary: true });
    if (!policy.ok) {
      console.error(policy.reason);
      process.exitCode = policy.exitCode;
    } else {
      console.log(policy.reason);
      const scan = runRepositoryScan({ binary, configPath, fullHistory });
      if (!scan.ok) process.exitCode = scan.exitCode;
    }
  } else {
    const verdict = verifyGitleaksPolicy({ binary, configPath, requireBinary: false });
    if (!verdict.ok) {
      console.error(verdict.reason);
      process.exitCode = verdict.exitCode;
    } else {
      console.log(verdict.reason);
    }
  }
}
