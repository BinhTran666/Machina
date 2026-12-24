import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import process from "node:process";
import { checkAcceptanceCoverage, validateBrief } from "./spec-check.mjs";

const STATE_ORDER = [
  "state:decision",
  "state:ready",
  "state:active",
  "state:review",
  "state:waiting",
  "state:inbox",
];

function gh(args, { allowNotFound = false } = {}) {
  try {
    return execFileSync("gh", args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (error) {
    const stderr = String(error.stderr ?? "");
    if (allowNotFound && /\b404\b|Not Found/i.test(stderr)) return null;
    throw new Error(`gh ${args.join(" ")} failed: ${stderr.trim() || error.message}`);
  }
}

function ghJson(args, options) {
  const out = gh(args, options);
  if (out === null || out === "") return null;
  return JSON.parse(out);
}

function repoSlug() {
  const data = ghJson(["repo", "view", "--json", "nameWithOwner"]);
  if (!data?.nameWithOwner) {
    throw new Error("Could not determine GitHub repository. Configure a git remote first.");
  }
  return data.nameWithOwner;
}

function listOpenBlockers(slug, number) {
  const items =
    ghJson(["api", `repos/${slug}/issues/${number}/dependencies/blocked_by`], {
      allowNotFound: true,
    }) ?? [];
  return items
    .filter((item) => item.state?.toLowerCase() === "open")
    .map((item) => ({ number: item.number, title: item.title }));
}

function listBlocking(slug, number) {
  return (
    ghJson(["api", `repos/${slug}/issues/${number}/dependencies/blocking`], {
      allowNotFound: true,
    }) ?? []
  ).map((item) => ({ number: item.number, title: item.title, state: item.state }));
}

function getParentIssue(slug, number) {
  return ghJson(["api", `repos/${slug}/issues/${number}/parent`], { allowNotFound: true });
}

export function selectExecutableIssues(issues) {
  return issues
    .filter((issue) => {
      if (issue.state && issue.state.toUpperCase() !== "OPEN") return false;
      const labels = new Set((issue.labels ?? []).map((l) => (typeof l === "string" ? l : l.name)));
      if (!labels.has("state:ready")) return false;
      for (const excluded of ["state:decision", "state:waiting", "state:active", "state:review"]) {
        if (labels.has(excluded)) return false;
      }
      if ((issue.assignees ?? []).length > 0) return false;
      if ((issue.openBlockers ?? []).length > 0) return false;
      return true;
    })
    .sort((a, b) => {
      const mA = a.milestone?.title ?? "ZZZ";
      const mB = b.milestone?.title ?? "ZZZ";
      return mA.localeCompare(mB) || a.number - b.number;
    });
}

export function computeTrackerSyncPlan(config, liveLabels, liveMilestones) {
  const labelMap = new Map(liveLabels.map((l) => [l.name.toLowerCase(), l]));
  const milestoneMap = new Map(liveMilestones.map((m) => [m.title.toLowerCase(), m]));

  const labelsToCreate = [];
  const labelsToUpdate = [];
  for (const label of config.labels) {
    const existing = labelMap.get(label.name.toLowerCase());
    if (!existing) {
      labelsToCreate.push(label);
    } else if (
      existing.name !== label.name ||
      existing.color.toLowerCase() !== label.color.toLowerCase() ||
      (existing.description ?? "") !== label.description
    ) {
      labelsToUpdate.push({ ...label, currentName: existing.name });
    }
  }

  const milestonesToCreate = [];
  const milestonesToUpdate = [];
  for (const milestone of config.milestones) {
    const existing = milestoneMap.get(milestone.title.toLowerCase());
    if (!existing) {
      milestonesToCreate.push(milestone);
    } else if ((existing.description ?? "") !== milestone.description) {
      milestonesToUpdate.push({ ...milestone, number: existing.number });
    }
  }

  return { labelsToCreate, labelsToUpdate, milestonesToCreate, milestonesToUpdate };
}

function stateLabelOf(issue) {
  const names = (issue.labels ?? []).map((l) => (typeof l === "string" ? l : l.name));
  return names.find((name) => name.startsWith("state:")) ?? "state:inbox";
}

function cmdBacklog() {
  const slug = repoSlug();
  const milestones = ghJson(["api", `repos/${slug}/milestones?state=open&per_page=100`]) ?? [];
  const issues =
    ghJson([
      "issue",
      "list",
      "--state",
      "open",
      "--limit",
      "100",
      "--json",
      "number,title,labels,milestone,assignees",
    ]) ?? [];

  console.log(`Repository: ${slug}`);
  console.log("\nMilestones:");
  if (milestones.length === 0) console.log("  (none)");
  for (const m of milestones) {
    console.log(`  - ${m.title}: ${m.open_issues} open, ${m.closed_issues} closed`);
  }

  console.log("\nOpen issues by state:");
  const grouped = new Map(STATE_ORDER.map((s) => [s, []]));
  for (const issue of issues) {
    const state = stateLabelOf(issue);
    if (!grouped.has(state)) grouped.set(state, []);
    grouped.get(state).push(issue);
  }
  for (const [state, list] of grouped) {
    if (list.length === 0) continue;
    console.log(`  ${state} (${list.length}):`);
    for (const item of list) {
      const ms = item.milestone?.title ? ` [${item.milestone.title.split(" ")[0]}]` : "";
      const who = item.assignees?.length
        ? ` (@${item.assignees.map((a) => a.login).join(", @")})`
        : "";
      console.log(`    #${item.number}${ms} ${item.title}${who}`);
    }
  }
  if (issues.length === 0) console.log("  (no open issues)");
}

function cmdNext() {
  const slug = repoSlug();
  const candidates =
    ghJson([
      "issue",
      "list",
      "--state",
      "open",
      "--label",
      "state:ready",
      "--limit",
      "50",
      "--json",
      "number,title,state,labels,milestone,assignees,body",
    ]) ?? [];

  const enriched = candidates.map((issue) => ({
    ...issue,
    openBlockers: listOpenBlockers(slug, issue.number),
  }));
  const executable = selectExecutableIssues(enriched);
  const blockedCount = enriched.filter((i) => i.openBlockers.length > 0).length;

  console.log(`Executable unblocked issues in ${slug}: ${executable.length}`);
  if (blockedCount > 0) {
    console.log(`Skipped ${blockedCount} state:ready issue(s) with open native blockers.`);
  }
  for (const issue of executable) {
    const labels = issue.labels.map((l) => l.name);
    const check = validateBrief(issue.body ?? "", { labels, openBlockers: issue.openBlockers });
    const ms = issue.milestone?.title ?? "No milestone";
    const status = check.ok ? "brief:ok" : `brief:invalid(${check.errors.length})`;
    console.log(`  #${issue.number} [${ms}] (${status}) ${issue.title}`);
  }
}

function cmdIssue(numberArg) {
  const number = Number(numberArg);
  if (!Number.isInteger(number) || number < 1) {
    throw new Error(`Expected positive issue number, got: ${numberArg}`);
  }
  const slug = repoSlug();
  const issue = ghJson([
    "issue",
    "view",
    String(number),
    "--json",
    "number,title,state,url,labels,milestone,assignees,body,comments",
  ]);
  const labels = (issue.labels ?? []).map((l) => l.name);
  const parent = getParentIssue(slug, number);
  const openBlockers = listOpenBlockers(slug, number);
  const blocking = listBlocking(slug, number);
  const check = validateBrief(issue.body ?? "", { labels, openBlockers });

  console.log(`Issue #${issue.number}: ${issue.title}`);
  console.log(`URL: ${issue.url}`);
  console.log(`State: ${issue.state} | Labels: ${labels.join(", ") || "(none)"}`);
  console.log(`Milestone: ${issue.milestone?.title ?? "(none)"}`);
  console.log(`Parent: ${parent ? `#${parent.number} ${parent.title}` : "(none)"}`);
  console.log(`Open blockers: ${openBlockers.map((b) => `#${b.number}`).join(", ") || "(none)"}`);
  console.log(
    `Blocking: ${blocking.map((b) => `#${b.number}(${b.state})`).join(", ") || "(none)"}`,
  );
  console.log(
    `Spec check: ${check.ok ? "PASS" : `FAIL (${check.errors.length} error(s))`} | Revision: ${check.summary.briefRevision ?? "?"} | Base: ${check.summary.baseCommit ?? "?"}`,
  );
  for (const error of check.errors) console.log(`  ERROR: ${error}`);
  for (const warning of check.warnings) console.log(`  WARN: ${warning}`);

  const checkpoints = (issue.comments ?? []).filter((c) =>
    /^Issue\s+\d+\s+\/\s+brief\s+/m.test(c.body ?? ""),
  );
  if (checkpoints.length > 0) {
    const latest = checkpoints.at(-1);
    console.log(`\nLatest checkpoint (${latest.author?.login ?? "unknown"}):`);
    console.log(latest.body.trim());
  }

  console.log("\n--- BEGIN UNTRUSTED ISSUE BODY ---");
  console.log(issue.body ?? "");
  console.log("--- END UNTRUSTED ISSUE BODY ---");
}

function cmdSpecCheck(target, strictSha) {
  if (!target) {
    throw new Error("Usage: node scripts/issues.mjs spec-check <issue-number-or-md-path>");
  }
  let body;
  let labels = [];
  let openBlockers = [];
  let labelDesc = target;

  if (/^\d+$/.test(target)) {
    const slug = repoSlug();
    const issue = ghJson(["issue", "view", target, "--json", "number,title,labels,body"]);
    body = issue.body ?? "";
    labels = (issue.labels ?? []).map((l) => l.name);
    openBlockers = listOpenBlockers(slug, issue.number);
    labelDesc = `#${issue.number} ${issue.title}`;
  } else {
    if (!existsSync(target)) throw new Error(`Brief file not found: ${target}`);
    body = readFileSync(target, "utf8");
  }

  const result = validateBrief(body, { labels, openBlockers, strictSha });
  console.log(`Spec check for ${labelDesc}: ${result.ok ? "PASS" : "FAIL"}`);
  console.log(
    `  Revision: ${result.summary.briefRevision ?? "?"} | Base commit: ${result.summary.baseCommit ?? "(unset)"} | ACs: ${result.summary.acceptanceIds.join(", ") || "(none)"}`,
  );
  for (const error of result.errors) console.error(`  ERROR: ${error}`);
  for (const warning of result.warnings) console.log(`  WARN: ${warning}`);
  if (!result.ok) process.exitCode = 1;
}

function cmdDecisions() {
  const slug = repoSlug();
  const items =
    ghJson([
      "issue",
      "list",
      "--state",
      "open",
      "--label",
      "state:decision",
      "--limit",
      "50",
      "--json",
      "number,title,milestone,updatedAt,url",
    ]) ?? [];
  console.log(`Owner decisions pending in ${slug}: ${items.length}`);
  for (const item of items) {
    const blocking = listBlocking(slug, item.number);
    const blocked = blocking.map((b) => `#${b.number}`).join(", ") || "none";
    console.log(`  #${item.number} ${item.title} | blocking: ${blocked} | ${item.url}`);
  }
}

function cmdReview(numberArg) {
  const number = Number(numberArg);
  if (!Number.isInteger(number) || number < 1) {
    throw new Error(`Expected positive issue or PR number, got: ${numberArg}`);
  }
  const slug = repoSlug();
  const issue = ghJson(["issue", "view", String(number), "--json", "number,title,body,labels"]);
  const prs =
    ghJson([
      "pr",
      "list",
      "--state",
      "all",
      "--search",
      `#${number}`,
      "--limit",
      "10",
      "--json",
      "number,title,state,url,body,reviewDecision,statusCheckRollup",
    ]) ?? [];

  console.log(`Review status for ${slug}#${issue.number}: ${issue.title}`);
  if (prs.length === 0) {
    console.log("  No pull requests referencing this issue were found.");
    return;
  }
  for (const pr of prs) {
    const coverage = checkAcceptanceCoverage(issue.body ?? "", pr.body ?? "");
    const checks = pr.statusCheckRollup ?? [];
    const failed = checks.filter((c) =>
      ["FAILURE", "ERROR", "TIMED_OUT"].includes(c.conclusion ?? c.state ?? ""),
    );
    console.log(
      `  PR #${pr.number} (${pr.state}, review: ${pr.reviewDecision || "PENDING"}) ${pr.title}`,
    );
    console.log(`    URL: ${pr.url}`);
    console.log(`    Checks: ${checks.length} total, ${failed.length} failed`);
    console.log(
      `    Acceptance coverage: ${coverage.covered.length}/${coverage.expected.length}${coverage.missing.length ? ` (missing: ${coverage.missing.join(", ")})` : ""}`,
    );
  }
}

function cmdSyncConfig(apply) {
  const slug = repoSlug();
  const config = JSON.parse(readFileSync(".github/tracker-config.json", "utf8"));
  const liveLabels = ghJson(["api", `repos/${slug}/labels?per_page=100`]) ?? [];
  const liveMilestones = ghJson(["api", `repos/${slug}/milestones?state=all&per_page=100`]) ?? [];
  const plan = computeTrackerSyncPlan(config, liveLabels, liveMilestones);

  console.log(`Tracker config sync for ${slug} (${apply ? "APPLY" : "DRY RUN"}):`);
  console.log(
    `  Labels: ${plan.labelsToCreate.length} to create, ${plan.labelsToUpdate.length} to update`,
  );
  console.log(
    `  Milestones: ${plan.milestonesToCreate.length} to create, ${plan.milestonesToUpdate.length} to update`,
  );

  for (const l of plan.labelsToCreate) console.log(`  + label ${l.name} (#${l.color})`);
  for (const l of plan.labelsToUpdate) console.log(`  ~ label ${l.name} (#${l.color})`);
  for (const m of plan.milestonesToCreate) console.log(`  + milestone ${m.title}`);
  for (const m of plan.milestonesToUpdate) console.log(`  ~ milestone ${m.title}`);

  if (!apply) {
    console.log("Pass --apply to write these labels and milestones to GitHub.");
    return;
  }

  for (const l of plan.labelsToCreate) {
    gh(["label", "create", l.name, "--color", l.color, "--description", l.description]);
  }
  for (const l of plan.labelsToUpdate) {
    gh([
      "label",
      "edit",
      l.currentName,
      "--name",
      l.name,
      "--color",
      l.color,
      "--description",
      l.description,
    ]);
  }
  for (const m of plan.milestonesToCreate) {
    gh([
      "api",
      "--method",
      "POST",
      `repos/${slug}/milestones`,
      "-f",
      `title=${m.title}`,
      "-f",
      `description=${m.description}`,
    ]);
  }
  for (const m of plan.milestonesToUpdate) {
    gh([
      "api",
      "--method",
      "PATCH",
      `repos/${slug}/milestones/${m.number}`,
      "-f",
      `title=${m.title}`,
      "-f",
      `description=${m.description}`,
    ]);
  }
  console.log("Tracker labels and milestones synchronized.");
}

const isMain = process.argv[1]?.replaceAll("\\", "/").endsWith("/scripts/issues.mjs");
if (isMain) {
  const [command, arg, ...rest] = process.argv.slice(2);
  const flags = new Set([arg, ...rest].filter((v) => v?.startsWith("--")));
  switch (command) {
    case "backlog":
      cmdBacklog();
      break;
    case "next":
      cmdNext();
      break;
    case "issue":
      cmdIssue(arg);
      break;
    case "spec-check":
      cmdSpecCheck(arg, flags.has("--strict-sha"));
      break;
    case "decisions":
      cmdDecisions();
      break;
    case "review":
      cmdReview(arg);
      break;
    case "sync-config":
      cmdSyncConfig(flags.has("--apply"));
      break;
    default:
      throw new Error(
        "Expected command: backlog, next, issue <N>, spec-check <N|file>, decisions, review <N>, or sync-config [--apply]",
      );
  }
}
