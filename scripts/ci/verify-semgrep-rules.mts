import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { collectSemgrepExplicitTargets } from "./semgrep-targets.mts";

const RULE_ID_RE = /^\s*-\s+id:\s*([A-Za-z0-9_.-]+)\s*$/;
const ANNOTATION_RE = /\/\/\s*(ruleid|ok):\s*([A-Za-z0-9_.-]+)/;

export function loadDefinedRules(rulesFile = ".semgrep/machina.yml") {
  const rules = new Set();
  const lines = readFileSync(rulesFile, "utf8").replaceAll("\r\n", "\n").split("\n");
  for (const line of lines) {
    const match = RULE_ID_RE.exec(line);
    if (match) rules.add(match[1]);
  }
  return rules;
}

export function parseFixtureExpectations(testsRoot = ".semgrep/tests") {
  const expectations = new Map();
  const testedPositive = new Set();
  const testedNegative = new Set();
  const referencedRules = new Set();

  for (const entry of readdirSync(testsRoot, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const full = path.join(entry.parentPath, entry.name);
    const rel = path.relative(testsRoot, full).replaceAll("\\", "/");
    const lines = readFileSync(full, "utf8").replaceAll("\r\n", "\n").split("\n");
    for (let idx = 0; idx < lines.length; idx += 1) {
      const match = ANNOTATION_RE.exec(lines[idx]);
      if (!match) continue;
      const [, kind, ruleId] = match;
      const targetLine = idx + 2;
      expectations.set(`${rel}:${targetLine}:${ruleId}`, { rel, line: targetLine, ruleId, kind });
      referencedRules.add(ruleId);
      if (kind === "ruleid") testedPositive.add(ruleId);
      else testedNegative.add(ruleId);
    }
  }

  return { expectations, testedPositive, testedNegative, referencedRules };
}

export function verifyFixtureCoverage(
  rulesFile = ".semgrep/machina.yml",
  testsRoot = ".semgrep/tests",
) {
  const definedRules = loadDefinedRules(rulesFile);
  if (definedRules.size === 0) {
    return { ok: false, errors: [`No rules found in ${rulesFile}`], definedRules };
  }
  const { expectations, testedPositive, testedNegative, referencedRules } =
    parseFixtureExpectations(testsRoot);
  const errors = [];
  for (const ruleId of [...referencedRules].sort()) {
    if (!definedRules.has(ruleId)) {
      errors.push(`Fixture annotation references unknown Semgrep rule '${ruleId}'`);
    }
  }
  for (const ruleId of [...definedRules].sort()) {
    if (!testedPositive.has(ruleId)) {
      errors.push(`Semgrep rule '${ruleId}' is missing a positive (// ruleid:) fixture`);
    }
    if (!testedNegative.has(ruleId)) {
      errors.push(`Semgrep rule '${ruleId}' is missing a negative (// ok:) fixture`);
    }
  }
  return { ok: errors.length === 0, errors, definedRules, expectations };
}

function resolveRuleId(checkId, definedRules) {
  const raw = String(checkId ?? "");
  for (const ruleId of definedRules) {
    if (raw === ruleId || raw.endsWith(`.${ruleId}`)) return ruleId;
  }
  return raw.split(".").at(-1) ?? raw;
}

export function evaluateSemgrepFixtureOutput(payload, expectations, definedRules) {
  if (typeof payload !== "object" || payload === null || !Array.isArray(payload.results)) {
    return {
      ok: false,
      exitCode: 2,
      reason: "Semgrep fixture payload is missing a valid results array",
    };
  }
  if (Array.isArray(payload.errors) && payload.errors.length > 0) {
    return {
      ok: false,
      exitCode: 2,
      reason: `Semgrep reported scan errors: ${JSON.stringify(payload.errors)}`,
    };
  }

  const actual = new Set();
  for (const res of payload.results) {
    const rel = String(res.path).replaceAll("\\", "/").replace(/^\.\//, "");
    const line = Number(res.start?.line);
    const ruleId = resolveRuleId(res.check_id, definedRules);
    actual.add(`${rel}:${line}:${ruleId}`);
  }

  const failures = [];
  const expectedPos = new Set();
  for (const [key, item] of expectations) {
    if (item.kind === "ruleid") {
      expectedPos.add(key);
      if (!actual.has(key)) failures.push(`MISSED expected finding: ${key}`);
    } else if (actual.has(key)) {
      failures.push(`FALSE POSITIVE on ok line: ${key}`);
    }
  }
  for (const key of actual) {
    if (!expectedPos.has(key)) failures.push(`UNEXPECTED finding: ${key}`);
  }

  if (failures.length > 0) {
    return { ok: false, exitCode: 1, reason: failures.join("\n") };
  }
  return {
    ok: true,
    exitCode: 0,
    positiveCount: expectedPos.size,
    negativeCount: expectations.size - expectedPos.size,
    reason: `Verified ${definedRules.size}/${definedRules.size} rules (${expectedPos.size} positive, ${expectations.size - expectedPos.size} negative fixtures)`,
  };
}

export function buildSemgrepFixtureArgs(
  rulesFile = ".semgrep/machina.yml",
  testsRoot = ".semgrep/tests",
) {
  return [
    "scan",
    "--config",
    path.resolve(rulesFile),
    "--no-git-ignore",
    "--metrics=off",
    "--disable-version-check",
    "--json",
    "--scan-unknown-extensions",
    ".",
    ...collectSemgrepExplicitTargets(testsRoot),
  ];
}

export function verifySemgrepRulesWithBinary({
  binary = "semgrep",
  rulesFile = ".semgrep/machina.yml",
  testsRoot = ".semgrep/tests",
  requireSemgrep = false,
} = {}) {
  const coverage = verifyFixtureCoverage(rulesFile, testsRoot);
  if (!coverage.ok) {
    return { ok: false, exitCode: 1, reason: coverage.errors.join("; ") };
  }

  const probe = spawnSync(binary, ["--version"], { encoding: "utf8" });
  if (probe.error || probe.status !== 0) {
    if (requireSemgrep) {
      return {
        ok: false,
        exitCode: 2,
        reason: `Required Semgrep CLI '${binary}' unavailable: ${probe.error?.message ?? probe.stderr.trim()}`,
      };
    }
    return {
      ok: true,
      exitCode: 0,
      mode: "coverage-only",
      reason: `Verified Semgrep fixture coverage (${coverage.definedRules.size} rules); '${binary}' binary not installed locally`,
    };
  }

  const tempDir = mkdtempSync(path.join(tmpdir(), "machina-semgrep-tests-"));
  try {
    const staged = path.join(tempDir, "tests");
    cpSync(testsRoot, staged, { recursive: true });
    // Override Semgrep's built-in default.semgrepignore so fixture paths like tests/ are never skipped.
    writeFileSync(path.join(staged, ".semgrepignore"), "");
    const proc = spawnSync(binary, buildSemgrepFixtureArgs(rulesFile, testsRoot), {
      cwd: staged,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
    if (proc.status !== 0) {
      return {
        ok: false,
        exitCode: 2,
        reason: `Semgrep execution failed (exit ${proc.status}): ${(proc.stderr || proc.stdout).trim()}`,
      };
    }

    let payload;
    try {
      payload = JSON.parse(proc.stdout);
    } catch (error) {
      return {
        ok: false,
        exitCode: 2,
        reason: `Semgrep fixture JSON parse failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }

    const evaluation = evaluateSemgrepFixtureOutput(
      payload,
      coverage.expectations,
      coverage.definedRules,
    );
    if (!evaluation.ok) return evaluation;
    return {
      ok: true,
      exitCode: 0,
      mode: "semgrep",
      reason: `Semgrep ${probe.stdout.trim()}: ${evaluation.reason}`,
    };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const verdict = verifySemgrepRulesWithBinary({
    binary: process.env.SEMGREP_BIN ?? "semgrep",
    requireSemgrep: process.argv.includes("--require-semgrep"),
  });
  if (verdict.ok) {
    console.log(verdict.reason);
  } else {
    console.error(verdict.reason);
    process.exitCode = verdict.exitCode;
  }
}
