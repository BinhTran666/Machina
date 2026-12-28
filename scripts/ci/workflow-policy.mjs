import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const PINNED_ACTION_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_./-]+)?@[0-9a-f]{40}$/;
const BLOCK_SCALAR_RE = /^[|>](?:[+-]\d*|\d+[+-]?)?$/;
const FORBIDDEN_ARTIFACT_PATH_RE = /(?:^|\/)(?:\.env|test-results|trace\.zip|check-diff-cache)/i;
const REQUIRED_VERIFY_HOSTS = ["ubuntu-24.04", "windows-2025", "macos-26"];
const REQUIRED_CI_JOBS = ["fast-checks", "verify", "dependencies", "security"];

function stripComment(raw) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === "#" && !inSingle && !inDouble && (i === 0 || /\s/.test(raw[i - 1]))) {
      return raw.slice(0, i).trimEnd();
    }
  }
  return raw.trimEnd();
}

function indentOf(line) {
  let count = 0;
  while (count < line.length && line[count] === " ") count += 1;
  return count;
}

function parseMappingEntry(cleanedTrimmed) {
  const match = /^(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_.-]+))\s*:(?:\s+(.*)|\s*)$/.exec(
    cleanedTrimmed,
  );
  if (!match) return null;
  return {
    key: match[1] ?? match[2] ?? match[3],
    value: (match[4] ?? "").trim(),
  };
}

function unquoteScalar(raw) {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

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

function parseTopLevelBlocks(lines) {
  const blocks = new Map();
  let current = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    if (indentOf(line) === 0) {
      const parsed = parseMappingEntry(stripComment(line).trim());
      if (!parsed) continue;
      current = { key: parsed.key, inline: parsed.value, line: i + 1, entries: [] };
      blocks.set(parsed.key, current);
    } else if (current) {
      current.entries.push({ line: i + 1, text: line });
    }
  }
  return blocks;
}

function parseJobs(jobsBlock) {
  const jobs = new Map();
  if (!jobsBlock) return jobs;
  let jobIndent = null;
  let current = null;
  for (const entry of jobsBlock.entries) {
    const cleaned = stripComment(entry.text);
    const trimmed = cleaned.trim();
    if (!trimmed) continue;
    const indent = indentOf(entry.text);
    if (jobIndent === null) jobIndent = indent;
    if (indent === jobIndent) {
      const parsed = parseMappingEntry(trimmed);
      if (parsed && parsed.value === "") {
        current = { id: parsed.key, line: entry.line, indent, entries: [] };
        jobs.set(parsed.key, current);
      }
    } else if (current) {
      current.entries.push(entry);
    }
  }
  return jobs;
}

function jobChildIndent(job) {
  for (const entry of job.entries) {
    const cleaned = stripComment(entry.text).trim();
    if (!cleaned) continue;
    return indentOf(entry.text);
  }
  return job.indent + 2;
}

function parseSteps(job) {
  const steps = [];
  const childIndent = jobChildIndent(job);
  let inSteps = false;
  let stepsIndent = -1;
  let stepDashIndent = null;
  let current = null;

  for (const entry of job.entries) {
    const indent = indentOf(entry.text);
    const trimmed = entry.text.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      if (current) current.entries.push(entry);
      continue;
    }

    if (!inSteps) {
      if (indent === childIndent) {
        const parsed = parseMappingEntry(stripComment(trimmed));
        if (parsed && parsed.key === "steps" && parsed.value === "") {
          inSteps = true;
          stepsIndent = indent;
        }
      }
      continue;
    }

    const dashMatch = /^(-\s+)(.*)$/.exec(trimmed);
    if (indent < stepsIndent || (indent === stepsIndent && !dashMatch)) {
      break;
    }

    if (
      dashMatch &&
      (stepDashIndent === null || indent === stepDashIndent || indent === stepsIndent)
    ) {
      stepDashIndent = indent;
      const keyIndent = indent + dashMatch[1].length;
      current = {
        line: entry.line,
        keyIndent,
        entries: [
          {
            line: entry.line,
            text: `${" ".repeat(keyIndent)}${dashMatch[2]}`,
          },
        ],
      };
      steps.push(current);
    } else if (current) {
      current.entries.push(entry);
    }
  }

  return steps.map(extractStepFields);
}

function extractStepFields(step) {
  const fields = {
    line: step.line,
    uses: null,
    usesLine: step.line,
    ifExpr: null,
    withBlock: new Map(),
    runBlocks: [],
  };
  const keyIndent = step.keyIndent;
  let activeKey = null;
  let activeBlockIndent = -1;

  for (const entry of step.entries) {
    const indent = indentOf(entry.text);
    const trimmed = entry.text.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      if (activeKey === "run") {
        fields.runBlocks[fields.runBlocks.length - 1].lines.push(entry);
      }
      continue;
    }

    if (activeKey === "run" && indent > activeBlockIndent) {
      fields.runBlocks[fields.runBlocks.length - 1].lines.push(entry);
      continue;
    }
    if (activeKey === "with" && indent > activeBlockIndent) {
      const cleaned = stripComment(trimmed);
      const parsed = parseMappingEntry(cleaned);
      if (parsed) {
        fields.withBlock.set(parsed.key, {
          value: unquoteScalar(parsed.value),
          line: entry.line,
          extraLines: [],
        });
      } else if (fields.withBlock.size > 0) {
        const lastKey = [...fields.withBlock.keys()].at(-1);
        fields.withBlock.get(lastKey).extraLines.push({ line: entry.line, text: cleaned });
      }
      continue;
    }

    activeKey = null;
    if (indent !== keyIndent) continue;
    const cleaned = stripComment(trimmed);
    const parsed = parseMappingEntry(cleaned);
    if (!parsed) continue;
    const { key, value: val } = parsed;
    if (key === "uses") {
      fields.uses = unquoteScalar(val);
      fields.usesLine = entry.line;
    } else if (key === "if") {
      fields.ifExpr = unquoteScalar(val);
    } else if (key === "with") {
      activeKey = "with";
      activeBlockIndent = indent;
    } else if (key === "run") {
      if (BLOCK_SCALAR_RE.test(val)) {
        activeKey = "run";
        activeBlockIndent = indent;
        fields.runBlocks.push({ line: entry.line, lines: [] });
      } else {
        fields.runBlocks.push({ line: entry.line, lines: [{ line: entry.line, text: val }] });
      }
    }
  }
  return fields;
}

function checkPermissionsBlock(file, block, findings, contextLabel) {
  if (!block) {
    findings.push({
      file,
      line: 1,
      rule: "read-only-permissions",
      message: `${contextLabel} must declare explicit read-only permissions`,
    });
    return;
  }
  if (block.inline) {
    if (block.inline !== "{}") {
      findings.push({
        file,
        line: block.line,
        rule: "read-only-permissions",
        message: `${contextLabel} has unsafe inline permissions: ${block.inline}`,
      });
    }
    return;
  }
  if (block.entries.length === 0) {
    findings.push({
      file,
      line: block.line,
      rule: "read-only-permissions",
      message: `${contextLabel} has an empty permissions block`,
    });
    return;
  }
  for (const entry of block.entries) {
    const cleaned = stripComment(entry.text).trim();
    if (!cleaned) continue;
    const parsed = parseMappingEntry(cleaned);
    if (!parsed) continue;
    const scope = parsed.key;
    const access = unquoteScalar(parsed.value);
    if (access !== "read" && access !== "none") {
      findings.push({
        file,
        line: entry.line,
        rule: "read-only-permissions",
        message: `${contextLabel} grants non-read permission (${scope}: ${access})`,
      });
    }
    if (scope !== "contents" && access !== "none") {
      findings.push({
        file,
        line: entry.line,
        rule: "read-only-permissions",
        message: `${contextLabel} requests unnecessary permission scope (${scope}: ${access})`,
      });
    }
  }
}

function checkJobPermissions(file, job, findings) {
  const childIndent = jobChildIndent(job);
  let inPerm = false;
  for (const entry of job.entries) {
    const indent = indentOf(entry.text);
    const cleaned = stripComment(entry.text).trim();
    if (!cleaned) continue;
    if (indent === childIndent) {
      const parsed = parseMappingEntry(cleaned);
      if (parsed && parsed.key === "permissions") {
        if (parsed.value && parsed.value !== "{}") {
          findings.push({
            file,
            line: entry.line,
            rule: "read-only-permissions",
            message: `Job '${job.id}' sets unsafe inline permissions: ${parsed.value}`,
          });
        }
        inPerm = !parsed.value;
        continue;
      }
    }
    if (inPerm) {
      if (indent <= childIndent) {
        inPerm = false;
        continue;
      }
      const parsed = parseMappingEntry(cleaned);
      if (!parsed) continue;
      const scope = parsed.key;
      const access = unquoteScalar(parsed.value);
      if (access !== "read" && access !== "none") {
        findings.push({
          file,
          line: entry.line,
          rule: "read-only-permissions",
          message: `Job '${job.id}' escalates permission (${scope}: ${access})`,
        });
      } else if (scope !== "contents" && access !== "none") {
        findings.push({
          file,
          line: entry.line,
          rule: "read-only-permissions",
          message: `Job '${job.id}' requests unnecessary permission scope (${scope}: ${access})`,
        });
      }
    }
  }
}

function parseNeedsList(job) {
  const childIndent = jobChildIndent(job);
  const needs = [];
  let inNeeds = false;
  for (const entry of job.entries) {
    const indent = indentOf(entry.text);
    const cleaned = stripComment(entry.text).trim();
    if (!cleaned) continue;
    if (indent === childIndent) {
      const parsed = parseMappingEntry(cleaned);
      if (parsed && parsed.key === "needs") {
        const inline = parsed.value;
        if (inline.startsWith("[") && inline.endsWith("]")) {
          for (const item of inline.slice(1, -1).split(",")) {
            const name = unquoteScalar(item);
            if (name) needs.push(name);
          }
        } else if (inline) {
          needs.push(unquoteScalar(inline));
        } else {
          inNeeds = true;
        }
        continue;
      }
    }
    if (inNeeds) {
      if (indent < childIndent || (indent === childIndent && !cleaned.startsWith("-"))) break;
      const item = /^-\s+(.+)$/.exec(cleaned);
      if (item) needs.push(unquoteScalar(item[1]));
    }
  }
  return needs;
}

function getJobScalar(job, key) {
  const childIndent = jobChildIndent(job);
  for (const entry of job.entries) {
    if (indentOf(entry.text) !== childIndent) continue;
    const cleaned = stripComment(entry.text).trim();
    const parsed = parseMappingEntry(cleaned);
    if (parsed && parsed.key === key) {
      return { value: unquoteScalar(parsed.value), line: entry.line };
    }
  }
  return null;
}

export function validateWorkflowText(file, content) {
  const findings = [];
  const lines = content.replaceAll("\r\n", "\n").split("\n");
  const blocks = parseTopLevelBlocks(lines);
  const onBlock = blocks.get("on");
  const onText = [
    onBlock?.inline ?? "",
    ...(onBlock?.entries.map((e) => stripComment(e.text)) ?? []),
  ].join("\n");
  const isPullRequestWorkflow = /\bpull_request\b/.test(onText);

  if (/\bpull_request_target\b|\bworkflow_run\b/.test(onText)) {
    findings.push({
      file,
      line: onBlock?.line ?? 1,
      rule: "no-privileged-pr-trigger",
      message: "Privileged pull_request_target and workflow_run triggers are forbidden",
    });
  }

  checkPermissionsBlock(file, blocks.get("permissions"), findings, "Top-level workflow");

  const concurrency = blocks.get("concurrency");
  if (!concurrency) {
    findings.push({
      file,
      line: 1,
      rule: "require-concurrency",
      message: "Workflow must declare a concurrency group",
    });
  } else if (isPullRequestWorkflow) {
    const cancelEntry = concurrency.entries.find((e) => {
      const parsed = parseMappingEntry(stripComment(e.text).trim());
      return parsed?.key === "cancel-in-progress";
    });
    const cancelValue = cancelEntry
      ? unquoteScalar(parseMappingEntry(stripComment(cancelEntry.text).trim())?.value ?? "")
      : "";
    if (!cancelEntry || cancelValue === "true" || !/pull_request/.test(cancelValue)) {
      findings.push({
        file,
        line: cancelEntry?.line ?? concurrency.line,
        rule: "pr-only-cancel",
        message:
          "PR workflows must only cancel superseded pull_request runs (never default-branch pushes)",
      });
    }
  }

  for (let i = 0; i < lines.length; i += 1) {
    const cleaned = stripComment(lines[i]);
    if (hasDisallowedSecretReference(cleaned)) {
      findings.push({
        file,
        line: i + 1,
        rule: "no-secrets-in-pr-workflow",
        message: "Workflows must remain secret-free without explicit authorization",
      });
    }
  }

  const jobs = parseJobs(blocks.get("jobs"));
  if (jobs.size === 0) {
    findings.push({ file, line: 1, rule: "require-jobs", message: "Workflow defines no jobs" });
    return findings;
  }

  for (const job of jobs.values()) {
    checkJobPermissions(file, job, findings);
    const jobUses = getJobScalar(job, "uses");
    if (jobUses) {
      if (!jobUses.value.startsWith("./") && !PINNED_ACTION_RE.test(jobUses.value)) {
        findings.push({
          file,
          line: jobUses.line,
          rule: "pin-action-sha",
          message: `Reusable workflow '${jobUses.value}' must be pinned to a full 40-character commit SHA`,
        });
      }
      continue;
    }

    const timeout = getJobScalar(job, "timeout-minutes");
    const timeoutVal = timeout ? Number(timeout.value) : Number.NaN;
    if (!timeout || !Number.isFinite(timeoutVal) || timeoutVal <= 0 || timeoutVal > 60) {
      findings.push({
        file,
        line: timeout?.line ?? job.line,
        rule: "require-job-timeout",
        message: `Job '${job.id}' must declare a bounded timeout-minutes (1..60)`,
      });
    }

    const steps = parseSteps(job);
    for (const step of steps) {
      if (step.uses) {
        if (!step.uses.startsWith("./") && !PINNED_ACTION_RE.test(step.uses)) {
          findings.push({
            file,
            line: step.usesLine,
            rule: "pin-action-sha",
            message: `Action '${step.uses}' must be pinned to a full 40-character commit SHA`,
          });
        }

        const actionName = step.uses.split("@")[0];
        if (actionName === "actions/checkout") {
          const persist = step.withBlock.get("persist-credentials");
          if (persist?.value !== "false") {
            findings.push({
              file,
              line: persist?.line ?? step.usesLine,
              rule: "checkout-persist-credentials",
              message: "actions/checkout must explicitly set persist-credentials: false",
            });
          }
        }

        if (isPullRequestWorkflow) {
          if (actionName === "Swatinem/rust-cache") {
            const saveIf = step.withBlock.get("save-if");
            if (!saveIf || !isStrictDefaultBranchPushGuard(saveIf.value)) {
              findings.push({
                file,
                line: saveIf?.line ?? step.usesLine,
                rule: "isolate-pr-cache-writes",
                message:
                  "Swatinem/rust-cache in PR workflows must strictly restrict save-if to default-branch pushes",
              });
            }
          }
          if (actionName === "actions/cache" || actionName === "actions/cache/save") {
            if (!step.ifExpr || !isStrictDefaultBranchPushGuard(step.ifExpr)) {
              findings.push({
                file,
                line: step.usesLine,
                rule: "isolate-pr-cache-writes",
                message: `${actionName} in PR workflows must strictly guard writes to default-branch pushes (use actions/cache/restore for PRs)`,
              });
            }
          }
          if (actionName === "actions/setup-node") {
            const cacheOpt = step.withBlock.get("cache");
            const pkgCache = step.withBlock.get("package-manager-cache");
            if (cacheOpt || pkgCache?.value !== "false") {
              findings.push({
                file,
                line: cacheOpt?.line ?? pkgCache?.line ?? step.usesLine,
                rule: "isolate-pr-cache-writes",
                message:
                  "actions/setup-node in PR workflows must disable built-in cache writes (package-manager-cache: false)",
              });
            }
          }
          if (actionName === "astral-sh/setup-uv") {
            const enableCache = step.withBlock.get("enable-cache");
            if (enableCache?.value !== "false") {
              findings.push({
                file,
                line: enableCache?.line ?? step.usesLine,
                rule: "isolate-pr-cache-writes",
                message: "astral-sh/setup-uv in PR workflows must set enable-cache: false",
              });
            }
          }
        }

        if (job.id === "cold-cache-verify") {
          if (actionName.startsWith("actions/cache") || actionName === "Swatinem/rust-cache") {
            findings.push({
              file,
              line: step.usesLine,
              rule: "cold-cache-no-restore",
              message: `cold-cache-verify must not restore or save caches (${actionName})`,
            });
          }
          if (actionName === "actions/setup-node") {
            const cacheOpt = step.withBlock.get("cache");
            const pkgCache = step.withBlock.get("package-manager-cache");
            if (cacheOpt || pkgCache?.value !== "false") {
              findings.push({
                file,
                line: step.usesLine,
                rule: "cold-cache-no-restore",
                message: "cold-cache-verify setup-node must disable package-manager caching",
              });
            }
          }
          if (actionName === "astral-sh/setup-uv") {
            const enableCache = step.withBlock.get("enable-cache");
            if (enableCache?.value !== "false") {
              findings.push({
                file,
                line: step.usesLine,
                rule: "cold-cache-no-restore",
                message: "cold-cache-verify setup-uv must set enable-cache: false",
              });
            }
          }
        }

        if (actionName === "actions/upload-artifact") {
          const retention = step.withBlock.get("retention-days");
          const days = retention ? Number(retention.value) : Number.NaN;
          const pathField = step.withBlock.get("path");
          const pathText = [
            pathField?.value ?? "",
            ...(pathField?.extraLines.map((e) => e.text) ?? []),
          ].join("\n");
          if (
            !Number.isFinite(days) ||
            days <= 0 ||
            days > 7 ||
            FORBIDDEN_ARTIFACT_PATH_RE.test(pathText)
          ) {
            findings.push({
              file,
              line: step.usesLine,
              rule: "minimal-safe-artifacts",
              message:
                "Artifact uploads must use retention-days <= 7 and never include raw traces or credentials",
            });
          }
        }
      }

      for (const runBlock of step.runBlocks) {
        for (const runLine of runBlock.lines) {
          if (/\$\{\{/.test(runLine.text)) {
            findings.push({
              file,
              line: runLine.line,
              rule: "no-unsafe-run-interpolation",
              message:
                "Pass dynamic GitHub expressions via step env: instead of interpolating ${{ ... }} inside run scripts",
            });
          }
        }
      }
    }
  }

  if (path.basename(file) === "ci.yml") {
    const verifyJob = jobs.get("verify");
    const verifyText = verifyJob?.entries.map((e) => stripComment(e.text)).join("\n") ?? "";
    if (
      !verifyJob ||
      !/fail-fast:\s*false/.test(verifyText) ||
      !REQUIRED_VERIFY_HOSTS.every((host) => verifyText.includes(host))
    ) {
      findings.push({
        file,
        line: verifyJob?.line ?? 1,
        rule: "verify-matrix-coverage",
        message:
          "ci.yml verify job must keep fail-fast: false and cover ubuntu-24.04, windows-2025, and macos-26",
      });
    }

    const gateJob = jobs.get("ci-required");
    const gateIf = gateJob ? getJobScalar(gateJob, "if") : null;
    const gateNeeds = gateJob ? parseNeedsList(gateJob) : [];
    const missingNeeds = REQUIRED_CI_JOBS.filter((req) => !gateNeeds.includes(req));
    if (!gateJob || gateIf?.value !== "always()" || missingNeeds.length > 0) {
      findings.push({
        file,
        line: gateJob?.line ?? 1,
        rule: "ci-required-structure",
        message: `ci.yml must define ci-required with if: always() and needs covering ${REQUIRED_CI_JOBS.join(", ")}`,
      });
    }
  }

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
