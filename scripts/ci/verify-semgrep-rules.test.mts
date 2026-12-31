import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  evaluateSemgrepReport,
  formatSemgrepSummary,
  semgrepRepoScanArgs,
} from "./run-semgrep.mts";
import { collectMtsScriptTargets } from "./semgrep-targets.mts";
import {
  evaluateSemgrepFixtureOutput,
  semgrepFixtureScanArgs,
  verifyFixtureCoverage,
  verifySemgrepRulesWithBinary,
} from "./verify-semgrep-rules.mts";

test("every custom Semgrep rule has both positive and negative fixtures and no unknown rule annotations", () => {
  const coverage = verifyFixtureCoverage(".semgrep/machina.yml", ".semgrep/tests");
  assert.equal(coverage.ok, true, coverage.errors.join("; "));
  assert.ok(coverage.definedRules.size >= 8);
  assert.ok(collectMtsScriptTargets(".semgrep/tests").includes("scripts/shell-rules.mts"));
});

test("collectMtsScriptTargets selects sorted nested .mts scripts and ignores other roots, dependency trees and symlinks", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "machina-semgrep-targets-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const nested of [
    ["scripts", "nested"],
    ["scripts", "node_modules", "pkg"],
    ["scripts", "dist"],
    ["node_modules", "pkg"],
    ["target"],
    ["apps"],
  ]) {
    mkdirSync(path.join(dir, ...nested), { recursive: true });
  }
  writeFileSync(path.join(dir, "scripts", "zeta.mts"), "export const zeta = 1;\n");
  writeFileSync(path.join(dir, "scripts", "nested", "alpha.mts"), "export const alpha = 1;\n");
  writeFileSync(path.join(dir, "scripts", "nested", "ignored.mjs"), "export const ignored = 1;\n");
  writeFileSync(
    path.join(dir, "scripts", "node_modules", "pkg", "dep.mts"),
    "export const dep = 1;\n",
  );
  writeFileSync(path.join(dir, "scripts", "dist", "built.mts"), "export const built = 1;\n");
  writeFileSync(path.join(dir, "node_modules", "pkg", "dep.mts"), "export const dep = 1;\n");
  writeFileSync(path.join(dir, "target", "dep.mts"), "export const dep = 1;\n");
  writeFileSync(path.join(dir, "apps", "app.mts"), "export const app = 1;\n");
  symlinkSync(
    path.join(dir, "apps"),
    path.join(dir, "scripts", "linked"),
    process.platform === "win32" ? "junction" : "dir",
  );

  assert.deepEqual(collectMtsScriptTargets(dir), ["scripts/nested/alpha.mts", "scripts/zeta.mts"]);
  assert.deepEqual(collectMtsScriptTargets(path.join(dir, "missing")), []);
  const fileBase = path.join(dir, "file-base");
  mkdirSync(fileBase);
  writeFileSync(path.join(fileBase, "scripts"), "not a directory\n");
  assert.deepEqual(collectMtsScriptTargets(fileBase), []);
});

test("repo and fixture Semgrep invocations keep the dot target and add explicit normalized .mts targets", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "machina-semgrep-args-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, "scripts", "nested"), { recursive: true });
  writeFileSync(path.join(dir, "scripts", "nested", "rule.mts"), "export const value = 1;\n");

  const repoArgs = semgrepRepoScanArgs(".semgrep/machina.yml", dir);
  assert.deepEqual(repoArgs.slice(0, 5), [
    "scan",
    "--config",
    ".semgrep/machina.yml",
    "--metrics=off",
    "--disable-version-check",
  ]);
  assert.ok(repoArgs.includes("--json"));
  assert.deepEqual(repoArgs.slice(-3), [
    "--scan-unknown-extensions",
    ".",
    "scripts/nested/rule.mts",
  ]);

  const fixtureArgs = semgrepFixtureScanArgs(".semgrep/machina.yml", dir);
  assert.equal(fixtureArgs[0], "scan");
  assert.equal(
    fixtureArgs[fixtureArgs.indexOf("--config") + 1],
    path.resolve(".semgrep/machina.yml"),
  );
  assert.ok(fixtureArgs.includes("--no-git-ignore"));
  assert.ok(fixtureArgs.includes("--metrics=off"));
  assert.ok(fixtureArgs.includes("--disable-version-check"));
  assert.ok(fixtureArgs.includes("--json"));
  assert.deepEqual(fixtureArgs.slice(-3), [
    "--scan-unknown-extensions",
    ".",
    "scripts/nested/rule.mts",
  ]);
});

test("verifyFixtureCoverage rejects fixture annotations referencing unknown rule IDs", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "machina-semgrep-cov-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(
    path.join(dir, "sample.ts"),
    "// ruleid: machina-unknown-rule-typo\nconst x = 1;\n",
  );
  const coverage = verifyFixtureCoverage(".semgrep/machina.yml", dir);
  assert.equal(coverage.ok, false);
  assert.ok(coverage.errors.some((err) => /unknown Semgrep rule/i.test(err)));
});

test("evaluateSemgrepFixtureOutput detects exact matches, missed findings, ok false positives, unexpected hits, and scan errors", () => {
  const defined = new Set(["machina-rule.v1"]);
  const expectations = new Map([
    ["a.ts:2:machina-rule.v1", { rel: "a.ts", line: 2, ruleId: "machina-rule.v1", kind: "ruleid" }],
    ["a.ts:4:machina-rule.v1", { rel: "a.ts", line: 4, ruleId: "machina-rule.v1", kind: "ok" }],
  ]);

  const pass = evaluateSemgrepFixtureOutput(
    {
      results: [{ path: "./a.ts", start: { line: 2 }, check_id: "semgrep.machina-rule.v1" }],
      errors: [],
    },
    expectations,
    defined,
  );
  assert.equal(pass.ok, true);

  const missed = evaluateSemgrepFixtureOutput({ results: [], errors: [] }, expectations, defined);
  assert.equal(missed.ok, false);
  assert.match(missed.reason, /MISSED expected finding/);

  const falsePos = evaluateSemgrepFixtureOutput(
    {
      results: [
        { path: "a.ts", start: { line: 2 }, check_id: "semgrep.machina-rule.v1" },
        { path: "a.ts", start: { line: 4 }, check_id: "semgrep.machina-rule.v1" },
      ],
      errors: [],
    },
    expectations,
    defined,
  );
  assert.equal(falsePos.ok, false);
  assert.match(falsePos.reason, /FALSE POSITIVE/);

  const unexpected = evaluateSemgrepFixtureOutput(
    {
      results: [
        { path: "a.ts", start: { line: 2 }, check_id: "semgrep.machina-rule.v1" },
        { path: "a.ts", start: { line: 9 }, check_id: "semgrep.machina-rule.v1" },
      ],
      errors: [],
    },
    expectations,
    defined,
  );
  assert.equal(unexpected.ok, false);
  assert.match(unexpected.reason, /UNEXPECTED finding/);

  const scanErr = evaluateSemgrepFixtureOutput(
    { results: [], errors: [{ message: "Pattern parse error" }] },
    expectations,
    defined,
  );
  assert.equal(scanErr.ok, false);
  assert.equal(scanErr.exitCode, 2);
});

test("missing required Semgrep CLI fails distinctly with exit code 2", () => {
  const verdict = verifySemgrepRulesWithBinary({
    binary: "machina-nonexistent-semgrep-binary",
    requireSemgrep: true,
  });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.exitCode, 2);
  assert.match(verdict.reason, /unavailable/i);
});

test("evaluateSemgrepReport distinguishes clean pass, blocking severities, warnings, zero-file scan, and scanner outage", () => {
  const clean = evaluateSemgrepReport(
    JSON.stringify({ results: [], errors: [], paths: { scanned: ["apps/desktop/src/main.tsx"] } }),
    0,
  );
  assert.equal(clean.status, "pass");
  assert.equal(clean.exitCode, 0);

  for (const sev of ["ERROR", "HIGH", "CRITICAL"]) {
    const blocking = evaluateSemgrepReport(
      JSON.stringify({
        results: [
          {
            check_id: "semgrep.machina-no-dangerously-set-inner-html",
            path: "apps/desktop/src/Bad.tsx",
            start: { line: 12 },
            extra: { severity: sev, message: "Avoid dangerouslySetInnerHTML" },
          },
        ],
        errors: [],
        paths: { scanned: ["apps/desktop/src/Bad.tsx"] },
      }),
      0,
    );
    assert.equal(blocking.status, "policy_violation");
    assert.equal(blocking.exitCode, 1);
    assert.match(formatSemgrepSummary(blocking), /machina-no-dangerously-set-inner-html/);
  }

  const warningOnly = evaluateSemgrepReport(
    JSON.stringify({
      results: [
        {
          check_id: "semgrep.machina-no-rust-shell-command",
          path: "crates/machina-platform/src/lib.rs",
          start: { line: 4 },
          extra: { severity: "WARNING", message: "Prefer direct argv execution" },
        },
      ],
      errors: [],
      paths: { scanned: ["crates/machina-platform/src/lib.rs"] },
    }),
    0,
  );
  assert.equal(warningOnly.status, "pass");
  assert.equal(warningOnly.warnings.length, 1);

  const scannerOutages: [string, number, string][] = [
    ["", 2, "fatal syntax error"],
    ["{not-json", 2, ""],
    ["null", 0, ""],
    ["{}", 0, ""],
    [JSON.stringify({ results: [], errors: [], paths: { scanned: [] } }), 0, ""],
    [JSON.stringify({ results: [], errors: [{ message: "Rule parse failure" }] }), 0, ""],
  ];
  for (const [raw, exitCode, stderr] of scannerOutages) {
    const res = evaluateSemgrepReport(raw, exitCode, stderr);
    assert.equal(res.status, "scanner_error");
    assert.equal(res.exitCode, 2);
  }

  const withStderr = evaluateSemgrepReport("", 2, "invalid pattern in rule");
  assert.match(withStderr.reason, /invalid pattern in rule/);
  const withScanErr = evaluateSemgrepReport(
    JSON.stringify({ results: [], errors: [{ message: "Rule parse failure" }] }),
    0,
  );
  assert.match(formatSemgrepSummary(withScanErr), /Rule parse failure/);
});
