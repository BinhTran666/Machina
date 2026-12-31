import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parse } from "smol-toml";
import {
  buildSyntheticSecretSample,
  evaluateGitleaksJsonReport,
  runRepositoryScan,
  scanContentForSecrets,
  verifyGitleaksPolicy,
} from "./secret-scan.mts";

test("synthetic secret samples across all Machina rules are caught and redacted without echoing secret material", () => {
  const sample = buildSyntheticSecretSample();
  const azdoSecret = `${"A".repeat(24)}`;
  const aiKey = `${"sk-proj"}-${"B1c2D3e4F5g6H7i8J9k0L1m2N3o4P5q6R7s8"}`;
  const pemHeader = `${"-----BEGIN "}OPENSSH PRIVATE KEY-----`;
  const combined = [sample.content, `AZDO_PAT="${azdoSecret}"`, `KEY=${aiKey}`, pemHeader].join(
    "\n",
  );

  const findings = scanContentForSecrets("synthetic.env", combined);
  const rules = new Set(findings.map((f) => f.rule));
  for (const expected of [
    "machina-github-token",
    "machina-linear-api-key",
    "machina-azdo-pat-assignment",
    "machina-ai-provider-key",
    "private-key-header",
  ]) {
    assert.ok(rules.has(expected), `Missing rule detection: ${expected}`);
  }
  const serialized = JSON.stringify(findings);
  for (const rawSecret of [sample.ghToken, sample.linearKey, azdoSecret, aiKey]) {
    assert.ok(!serialized.includes(rawSecret), "Secret material must never appear in findings");
  }
});

test("evaluateGitleaksJsonReport strips secret fields, rejects unredacted leaks, and returns exit 2 on invalid JSON", () => {
  const sample = buildSyntheticSecretSample();
  const redactedReport = JSON.stringify([
    {
      RuleID: "machina-github-token",
      File: "dirty.env",
      StartLine: 2,
      Commit: "abcdef1234567890",
      Secret: "REDACTED",
    },
  ]);
  const ok = evaluateGitleaksJsonReport(redactedReport, [sample.ghToken]);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.findings, [
    { ruleId: "machina-github-token", file: "dirty.env", line: 2, commit: "abcdef123456" },
  ]);

  const unredacted = JSON.stringify([{ RuleID: "machina-github-token", Secret: sample.ghToken }]);
  const leaked = evaluateGitleaksJsonReport(unredacted, [sample.ghToken]);
  assert.equal(leaked.ok, false);
  assert.equal(leaked.exitCode, 1);

  for (const bad of ["", "{broken", "{}"]) {
    const err = evaluateGitleaksJsonReport(bad);
    assert.equal(err.ok, false);
    assert.equal(err.exitCode, 2);
  }
});

test("clean content produces zero secret findings", () => {
  const findings = scanContentForSecrets("src/app.ts", "export const protocolVersion = 1;\n");
  assert.deepEqual(findings, []);
});

test("missing required scanner binary fails distinctly with exit code 2 in both verify and scan modes", () => {
  const verdict = verifyGitleaksPolicy({
    binary: "machina-nonexistent-gitleaks-binary",
    requireBinary: true,
  });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.exitCode, 2);
  assert.match(verdict.reason, /unavailable/i);

  const scan = runRepositoryScan({
    binary: "machina-nonexistent-gitleaks-binary",
    configPath: ".gitleaks.toml",
    fullHistory: false,
  });
  assert.equal(scan.ok, false);
  assert.equal(scan.exitCode, 2);
});

test("checked-in .gitleaks.toml parses cleanly, extends defaults, and avoids blanket allowlists", () => {
  const config = parse(readFileSync(".gitleaks.toml", "utf8")) as {
    extend?: { useDefault?: unknown };
    rules?: unknown;
    allowlist?: { paths?: unknown };
  };
  assert.equal(config.extend?.useDefault, true);
  assert.ok(Array.isArray(config.rules) && config.rules.length >= 4);
  const rawPaths = config.allowlist?.paths;
  const paths = Array.isArray(rawPaths)
    ? rawPaths.filter((p): p is string => typeof p === "string")
    : [];
  assert.ok(
    !paths.some((p) => p === ".*" || p === "^.*$" || p.includes("apps/") || p.includes("crates/")),
  );
});
