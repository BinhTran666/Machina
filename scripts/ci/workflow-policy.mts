import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { isMap, isNode, isScalar, isSeq, LineCounter, parseDocument, visit } from "yaml";

const PINNED_ACTION_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_./-]+)?@[0-9a-f]{40}$/;

const FORBIDDEN_ARTIFACT_PATH_RE = /(?:^|\/)(?:\.env|test-results|trace\.zip|check-diff-cache)/i;
const REQUIRED_VERIFY_HOSTS = ["ubuntu-24.04", "windows-2025", "macos-26"];
const REQUIRED_CI_JOBS = ["ci-scope", "fast-checks", "verify", "dependencies", "security"];

function hasDisallowedSecretReference(line) {
  if (!/\$\{\{/.test(line)) return false;
  for (const match of line.matchAll(/\$\{\{([\s\S]*?)\}\}/g)) {
    const expr = match[1].replace(/\bsecrets\.GITHUB_TOKEN\b/g, "");
    if (/\bsecrets\b/.test(expr)) return true;
  }
  return false;
}

export function isStrictDefaultBranchPushGuard(rawExpr) {
  if (typeof rawExpr !== "string" || !rawExpr.trim()) return false;
  let expr = rawExpr.trim();
  const wrapped = /^\$\{\{([\s\S]+)\}\}$/.exec(expr);
  if (wrapped) expr = wrapped[1].trim();
  const branchGroupRe =
    /\(\s*github\.ref\s*==\s*['"]refs\/heads\/(?:master|main)['"]\s*\|\|\s*github\.ref\s*==\s*['"]refs\/heads\/(?:main|master)['"]\s*\)/;
  const singleBranchRe = /github\.ref\s*==\s*['"]refs\/heads\/(?:master|main)['"]/;
  const hasPush = /\bgithub\.event_name\s*==\s*['"]push['"]/.test(expr);
  if (!hasPush) return false;

  // Replace the single allowed master/main OR-group; no other top-level || may appear.
  let withoutBranchOr = expr;
  if (branchGroupRe.test(expr)) {
    withoutBranchOr = expr.replace(branchGroupRe, "__BRANCH_OK__");
  } else if (singleBranchRe.test(expr)) {
    withoutBranchOr = expr.replace(singleBranchRe, "__BRANCH_OK__");
  } else {
    return false;
  }
  if (withoutBranchOr.includes("||")) return false;
  return /\bgithub\.event_name\s*==\s*['"]push['"]/.test(withoutBranchOr);
}

function field(node: unknown, key: string) {
  return isMap(node) ? node.get(key, true) : undefined;
}

function scalar(node: unknown) {
  return isScalar(node) && node.value != null ? String(node.value) : "";
}

function values(node: unknown) {
  if (isMap(node)) return node.items.map(({ key }) => scalar(key));
  return isSeq(node) ? node.items.map(scalar) : [scalar(node)];
}

function readOnly(node: unknown) {
  return (
    isMap(node) &&
    node.items.every(
      ({ key, value }) =>
        scalar(value) === "none" || (scalar(key) === "contents" && scalar(value) === "read"),
    )
  );
}

type Report = (node: unknown, rule: string, message: string) => void;

function checkPin(node: unknown, report: Report) {
  const uses = scalar(node);
  if (!uses.startsWith("./") && !PINNED_ACTION_RE.test(uses)) {
    report(
      node,
      "pin-action-sha",
      "Pin actions and reusable workflows to a full 40-character commit SHA",
    );
  }
}

function checkStep(step: unknown, pr: boolean, cold: boolean, report: Report) {
  const run = field(step, "run");
  if (scalar(run).includes("${{")) {
    report(
      run,
      "no-unsafe-run-interpolation",
      "Pass dynamic GitHub expressions via step env instead of interpolating them in shell scripts",
    );
  }
  const uses = field(step, "uses");
  if (!uses) return;
  checkPin(uses, report);
  const action = scalar(uses).split("@")[0];
  const inputs = field(step, "with");
  const input = (key: string) => scalar(field(inputs, key));
  if (action === "actions/checkout" && input("persist-credentials") !== "false") {
    report(uses, "checkout-persist-credentials", "Set persist-credentials to false on checkout");
  }
  if (action === "actions/upload-artifact") {
    const days = Number(input("retention-days"));
    if (
      !Number.isFinite(days) ||
      days <= 0 ||
      days > 7 ||
      FORBIDDEN_ARTIFACT_PATH_RE.test(input("path"))
    ) {
      report(
        uses,
        "minimal-safe-artifacts",
        "Keep artifacts for at most 7 days and exclude raw traces and credentials",
      );
    }
  }
  if (!pr && !cold) return;
  const rust = action === "Swatinem/rust-cache";
  const cacheAction = action === "actions/cache" || action.startsWith("actions/cache/");
  const implicitCache =
    (action === "actions/setup-node" &&
      (field(inputs, "cache") !== undefined || input("package-manager-cache") !== "false")) ||
    (action === "astral-sh/setup-uv" && input("enable-cache") !== "false");
  if (cold && (rust || cacheAction || implicitCache)) {
    report(uses, "cold-cache-no-restore", "Disable cache restores and writes in cold-cache-verify");
  }
  if (pr) {
    const writes = action === "actions/cache" || action === "actions/cache/save";
    if (
      implicitCache ||
      (rust && !isStrictDefaultBranchPushGuard(input("save-if"))) ||
      (writes && !isStrictDefaultBranchPushGuard(scalar(field(step, "if"))))
    ) {
      report(
        uses,
        "isolate-pr-cache-writes",
        "Disable implicit caching and restrict saves to default-branch pushes",
      );
    }
  }
}

function checkCiTriggers(on: unknown, report: Report) {
  if (!isMap(on)) return;
  for (const { value } of on.items) {
    if (!isMap(value)) continue;
    const paths = field(value, "paths") ?? field(value, "paths-ignore");
    if (paths !== undefined) {
      report(
        paths,
        "no-ci-path-filters",
        "Required CI workflows must not use paths or paths-ignore trigger filters",
      );
    }
  }
}

function checkCiScopeJob(jobs: unknown, report: Report) {
  const scope = field(jobs, "ci-scope");
  const steps = field(scope, "steps");
  const hasTrustedBase =
    isSeq(steps) &&
    steps.items.some((step) => {
      const action = scalar(field(step, "uses")).split("@")[0];
      const ref = scalar(field(field(step, "with"), "ref")).trim();
      return action === "actions/checkout" && ref === "${{ github.event.pull_request.base.sha }}";
    });
  if (!hasTrustedBase) {
    report(
      scope ?? jobs,
      "ci-scope-trusted-base",
      "ci-scope must check out github.event.pull_request.base.sha for trusted PR classification",
    );
  }
}

function checkGate(on: unknown, jobs: unknown, report: Report) {
  checkCiTriggers(on, report);
  checkCiScopeJob(jobs, report);
  const verify = field(jobs, "verify");
  const strategy = field(verify, "strategy");
  const hosts = field(field(strategy, "matrix"), "os");
  if (
    scalar(field(strategy, "fail-fast")) !== "false" ||
    !isSeq(hosts) ||
    !REQUIRED_VERIFY_HOSTS.every((host) => values(hosts).includes(host))
  ) {
    report(
      verify,
      "verify-matrix-coverage",
      `Disable fail-fast and include ${REQUIRED_VERIFY_HOSTS.join(", ")} in the verify matrix`,
    );
  }
  const gate = field(jobs, "ci-required");
  const needs = field(gate, "needs");
  if (
    scalar(field(gate, "if")) !== "always()" ||
    !isSeq(needs) ||
    !REQUIRED_CI_JOBS.every((job) => values(needs).includes(job))
  ) {
    report(
      gate,
      "ci-required-structure",
      `Run ci-required with always() after ${REQUIRED_CI_JOBS.join(", ")}`,
    );
  }
}

export function validateWorkflowText(file: string, content: string) {
  const lineCounter = new LineCounter();
  const doc = parseDocument(content, { lineCounter });
  const findings: { file: string; line: number; rule: string; message: string }[] = [];
  const report: Report = (node, rule, message) => {
    const offset = isNode(node) ? node.range?.[0] : undefined;
    findings.push({
      file,
      line: offset == null ? 1 : lineCounter.linePos(offset).line,
      rule,
      message,
    });
  };
  if (doc.errors.length) {
    return doc.errors.map((error) => ({
      file,
      line: lineCounter.linePos(error.pos[0]).line,
      rule: "invalid-workflow-yaml",
      message: error.code,
    }));
  }
  visit(doc, {
    Alias(_, node) {
      report(
        node,
        "invalid-workflow-yaml",
        "Use explicit workflow fields so policy can inspect their values",
      );
    },
    Scalar(_, node) {
      if (hasDisallowedSecretReference(scalar(node))) {
        report(
          node,
          "no-secrets-in-pr-workflow",
          "Workflows must remain secret-free without explicit authorization",
        );
      }
    },
  });
  const root = doc.contents;
  const on = field(root, "on");
  const events = values(on);
  const pr = events.includes("pull_request");
  if (events.includes("pull_request_target") || events.includes("workflow_run")) {
    report(
      on,
      "no-privileged-pr-trigger",
      "Privileged pull_request_target and workflow_run triggers are forbidden",
    );
  }
  const permissions = field(root, "permissions");
  if (!readOnly(permissions)) {
    report(
      permissions,
      "read-only-permissions",
      "Declare explicit permissions limited to contents read",
    );
  }
  const concurrency = field(root, "concurrency");
  if (!concurrency) {
    report(root, "require-concurrency", "Workflow must declare a concurrency group");
  } else if (pr && !scalar(field(concurrency, "cancel-in-progress")).includes("pull_request")) {
    report(concurrency, "pr-only-cancel", "Only cancel superseded pull_request runs");
  }
  const jobs = field(root, "jobs");
  if (!isMap(jobs) || !jobs.items.length) {
    report(jobs, "require-jobs", "Workflow defines no jobs");
    return findings;
  }
  for (const { key, value: job } of jobs.items) {
    const permissions = field(job, "permissions");
    if (permissions && !readOnly(permissions)) {
      report(
        permissions,
        "read-only-permissions",
        "Job permissions must be limited to contents read",
      );
    }
    const uses = field(job, "uses");
    if (uses) {
      checkPin(uses, report);
      continue;
    }
    const timeout = field(job, "timeout-minutes");
    const minutes = Number(scalar(timeout));
    if (!Number.isFinite(minutes) || minutes <= 0 || minutes > 60) {
      report(timeout ?? key, "require-job-timeout", "Declare a job timeout of 1 to 60 minutes");
    }
    const steps = field(job, "steps");
    if (isSeq(steps)) {
      for (const step of steps.items) {
        checkStep(step, pr, scalar(key) === "cold-cache-verify", report);
      }
    }
  }
  if (path.basename(file) === "ci.yml") checkGate(on, jobs, report);
  return findings;
}

export function validateWorkflowDirectory(dir = ".github/workflows") {
  const entries = readdirSync(dir)
    .filter((name) => /\.ya?ml$/i.test(name))
    .sort();
  const findings = [];
  for (const name of entries) {
    const full = path.join(dir, name);
    const content = readFileSync(full, "utf8");
    findings.push(...validateWorkflowText(full.replaceAll("\\", "/"), content));
  }
  return findings;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const targetDir = process.argv[2] ?? ".github/workflows";
  const findings = validateWorkflowDirectory(targetDir);
  if (findings.length > 0) {
    for (const f of findings) {
      console.error(`${f.file}:${f.line} [${f.rule}] ${f.message}`);
    }
    process.exitCode = 1;
  } else {
    console.log(`Workflow security policy passed for ${targetDir}`);
  }
}
