import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  evaluatePnpmAuditReport,
  formatAuditSummary,
  validateExceptionsConfig,
} from "./audit-policy.mts";

const CLEAN_REPORT = JSON.stringify({
  advisories: {},
  metadata: {
    vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0 },
  },
});

const HIGH_VULN_REPORT = JSON.stringify({
  advisories: {
    1099999: {
      id: 1099999,
      github_advisory_id: "GHSA-xxxx-yyyy-zzzz",
      module_name: "synthetic-pkg",
      severity: "high",
      title: "Synthetic prototype pollution",
      patched_versions: ">=2.0.0",
    },
  },
  metadata: {
    vulnerabilities: { info: 0, low: 0, moderate: 0, high: 1, critical: 0 },
  },
});

const MODERATE_ONLY_REPORT = JSON.stringify({
  advisories: {
    1088888: {
      id: 1088888,
      github_advisory_id: "GHSA-aaaa-bbbb-cccc",
      module_name: "moderate-pkg",
      severity: "moderate",
      title: "Synthetic ReDoS",
      patched_versions: ">=1.2.3",
    },
  },
  metadata: {
    vulnerabilities: { info: 0, low: 0, moderate: 1, high: 0, critical: 0 },
  },
});

test("clean pnpm audit report passes", () => {
  const result = evaluatePnpmAuditReport(CLEAN_REPORT, { exceptions: [] });
  assert.equal(result.status, "pass");
  assert.equal(result.exitCode, 0);
});

test("known high or critical synthetic vulnerability and metadata mismatch fail policy with exit code 1", () => {
  const result = evaluatePnpmAuditReport(HIGH_VULN_REPORT, { exceptions: [] });
  assert.equal(result.status, "policy_violation");
  assert.equal(result.exitCode, 1);
  assert.equal(result.blocking.length, 1);
  assert.match(formatAuditSummary(result), /GHSA-xxxx-yyyy-zzzz/);

  const mismatch = JSON.stringify({
    advisories: {},
    metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 1, critical: 0 } },
  });
  const mismatchRes = evaluatePnpmAuditReport(mismatch, { exceptions: [] });
  assert.equal(mismatchRes.status, "policy_violation");
  assert.equal(mismatchRes.exitCode, 1);
});

test("moderate-only advisory reports without blocking", () => {
  const result = evaluatePnpmAuditReport(MODERATE_ONLY_REPORT, { exceptions: [] });
  assert.equal(result.status, "pass");
  assert.equal(result.exitCode, 0);
  assert.equal(result.advisoryOnly.length, 1);
});

test("scanner outage, null advisories, or malformed JSON fail distinctly with exit code 2 (never clean)", () => {
  const registryError = JSON.stringify({
    error: { code: "E503", summary: "Audit endpoint unavailable" },
  });
  const nullAdvisories = JSON.stringify({
    advisories: null,
    metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0 } },
  });
  const nullAdvisoryItem = JSON.stringify({
    advisories: { 1: null },
    metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0 } },
  });
  for (const input of ["", "{broken", registryError, "{}", nullAdvisories, nullAdvisoryItem]) {
    const result = evaluatePnpmAuditReport(input, { exceptions: [] }, new Date(), "network reset");
    assert.equal(result.status, "scanner_error");
    assert.equal(result.exitCode, 2);
  }
  const withStderr = evaluatePnpmAuditReport("", { exceptions: [] }, new Date(), "EAI_AGAIN");
  assert.match(withStderr.reason, /EAI_AGAIN/);
});

test("time-boxed non-expired exception waives matching severity, but expired, impossible dates, wildcards, or severity upgrades fail", () => {
  const now = new Date("2026-12-28T00:00:00Z");
  const validConfig = {
    exceptions: [
      {
        id: "GHSA-xxxx-yyyy-zzzz",
        ecosystem: "npm",
        package: "synthetic-pkg",
        severity: "high",
        reason: "Transitive dev-only build dependency awaiting upstream patch",
        owner: "@BinhTran666",
        trackingUrl: "https://github.com/BinhTran666/Machina/issues/10",
        expiresOn: "2027-01-15",
      },
    ],
  };
  const waived = evaluatePnpmAuditReport(HIGH_VULN_REPORT, validConfig, now);
  assert.equal(waived.status, "pass");
  assert.equal(waived.waived.length, 1);

  // Severity upgrade from high -> critical must NOT be silently waived
  const upgradedReport = HIGH_VULN_REPORT.replace('"severity":"high"', '"severity":"critical"');
  const upgraded = evaluatePnpmAuditReport(upgradedReport, validConfig, now);
  assert.equal(upgraded.status, "policy_violation");

  // Expired date fails
  const expiredConfig = {
    exceptions: [{ ...validConfig.exceptions[0], expiresOn: "2026-12-01" }],
  };
  const expired = evaluatePnpmAuditReport(HIGH_VULN_REPORT, expiredConfig, now);
  assert.equal(expired.status, "policy_violation");
  assert.match(expired.reason, /expired/i);

  // Impossible calendar dates and padded/ecosystem wildcards fail
  for (const badPatch of [
    { expiresOn: "9999-99-99" },
    { expiresOn: "2027-02-31" },
    { package: " * " },
    { ecosystem: "*" },
  ]) {
    const badCfg = { exceptions: [{ ...validConfig.exceptions[0], ...badPatch }] };
    assert.equal(validateExceptionsConfig(badCfg, now).ok, false);
  }
});

test("checked-in .github/security-exceptions.json is valid and unexpired", () => {
  const config = JSON.parse(readFileSync(".github/security-exceptions.json", "utf8"));
  const result = validateExceptionsConfig(config);
  assert.equal(result.ok, true, result.errors.join("; "));
});
