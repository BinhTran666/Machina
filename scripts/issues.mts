import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { collectFeedback, formatFeedback } from "./pr-feedback.mts";
import process from "node:process";
import {
  evaluateIssueAccess,
  evaluatePullRequestAccess,
  fetchSanitizedPrReviews,
  filterTrustedComments,
  formatPrReviewsReport,
  loadTrustedAuthors,
} from "./github-trust.mts";
import { checkAcceptanceCoverage, validateBrief } from "./spec-check.mts";
import {
  createBoundaryNonce,
  formatUntrustedLine,
  wrapUntrustedBlock,
} from "./untrusted-github.mts";

const STATE_ORDER = [
  "state:decision",
  "state:ready",
  "state:active",
  "state:review",
  "state:waiting",
  "state:backlog",
];

type IssueLabel = {
  name: string;
};

type BlockingIssue = {
  number: number;
  title?: string;
  state?: string;
};

type GitHubIssue = {
  number: number;
  title: string;
  state?: string;
  body?: string;
  url?: string;
  labels?: Array<string | IssueLabel>;
  assignees?: Array<{ login?: string }>;
  milestone?: { title?: string } | null;
  author?: { login?: string };
  openBlockers?: BlockingIssue[];
};

type TrackerLabel = {
  name: string;
  color: string;
  description?: string;
};

type TrackerMilestone = {
  title: string;
  description?: string;
  previousTitle?: string;
};

type TrackerConfig = {
  labels: TrackerLabel[];
  milestones: TrackerMilestone[];
};

type LiveLabel = {
  name: string;
  color: string;
  description?: string | null;
};

type LiveMilestone = {
  title: string;
  description?: string | null;
  number: number;
};

function labelName(label: string | IssueLabel): string {
  return typeof label === "string" ? label : label.name;
}

function gh(args: string[], { allowNotFound = false }: { allowNotFound?: boolean } = {}) {
  try {
    return execFileSync("gh", args, {
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (error) {
    const stderr = String(error.stderr ?? "");
    if (allowNotFound && /\b404\b|Not Found/i.test(stderr)) return null;
    throw new Error(
      `GitHub request failed (${error.code ?? error.status}). Check authentication and repository access.`,
    );
  }
}

function ghJson(args: string[], options: { allowNotFound?: boolean } = {}) {
  const out = gh(args, options);
  if (out === null || out === "") return null;
  try {
    return JSON.parse(out);
  } catch {
    throw new Error("Invalid GitHub JSON response.");
  }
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

export function selectExecutableIssues(issues: GitHubIssue[]) {
  return issues
    .filter((issue) => {
      if (issue.state && issue.state.toUpperCase() !== "OPEN") return false;
      const labels = new Set((issue.labels ?? []).map(labelName));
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

export function computeTrackerSyncPlan(
  config: TrackerConfig,
  liveLabels: LiveLabel[],
  liveMilestones: LiveMilestone[],
) {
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
    const existing =
      milestoneMap.get(milestone.title.toLowerCase()) ??
      milestoneMap.get(milestone.previousTitle?.toLowerCase());
    if (!existing) {
      milestonesToCreate.push(milestone);
    } else if (
      existing.title !== milestone.title ||
      (existing.description ?? "") !== milestone.description
    ) {
      milestonesToUpdate.push({ ...milestone, number: existing.number });
    }
  }

  return { labelsToCreate, labelsToUpdate, milestonesToCreate, milestonesToUpdate };
}

function stateLabelOf(issue: GitHubIssue) {
  const names = (issue.labels ?? []).map(labelName);
  return names.find((name) => name.startsWith("state:")) ?? "state:backlog";
}

function cmdBacklog() {
  const trusted = loadTrustedAuthors();
  const slug = repoSlug();
  const milestones = ghJson(["api", `repos/${slug}/milestones?state=open&per_page=100`]) ?? [];
  const rawIssues =
    ghJson([
      "issue",
      "list",
      "--state",
      "open",
      "--limit",
      "100",
      "--json",
      "number,title,labels,milestone,assignees,author",
    ]) ?? [];
  const issues = [];
  let skipped = 0;
  for (const issue of rawIssues) {
    if (evaluateIssueAccess(issue, trusted).allowed) issues.push(issue);
    else skipped += 1;
  }

  console.log(`Repository: ${slug}`);
  if (skipped > 0) {
    console.log(`Skipped ${skipped} backlog/untrusted issue(s) (titles and bodies withheld).`);
  }
  console.log("\nMilestones:");
  if (milestones.length === 0) console.log("  (none)");
  for (const m of milestones) {
    console.log(
      `  - ${formatUntrustedLine(m.title)}: ${m.open_issues} open, ${m.closed_issues} closed`,
    );
  }

  console.log("\nOpen vetted issues by state:");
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
      const ms = item.milestone?.title
        ? ` [${formatUntrustedLine(item.milestone.title).split(" ")[0]}]`
        : "";
      const who = item.assignees?.length
        ? ` (@${item.assignees.map((a) => a.login).join(", @")})`
        : "";
      console.log(`    #${item.number}${ms} ${formatUntrustedLine(item.title)}${who}`);
    }
  }
  if (issues.length === 0) console.log("  (no open vetted issues)");
}

function cmdNext() {
  const trusted = loadTrustedAuthors();
  const slug = repoSlug();
  const rawCandidates =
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
      "number,title,state,labels,milestone,assignees,author,body",
    ]) ?? [];
  const candidates = [];
  let skippedUntrusted = 0;
  for (const issue of rawCandidates) {
    if (evaluateIssueAccess(issue, trusted).allowed) candidates.push(issue);
    else skippedUntrusted += 1;
  }

  const enriched = candidates.map((issue) => ({
    ...issue,
    openBlockers: listOpenBlockers(slug, issue.number),
  }));
  const executable = selectExecutableIssues(enriched);
  const blockedCount = enriched.filter((i) => i.openBlockers.length > 0).length;

  console.log(`Executable unblocked issues in ${slug}: ${executable.length}`);
  if (skippedUntrusted > 0) {
    console.log(`Skipped ${skippedUntrusted} non-allowlisted or backlog issue(s).`);
  }
  if (blockedCount > 0) {
    console.log(`Skipped ${blockedCount} state:ready issue(s) with open native blockers.`);
  }
  for (const issue of executable) {
    const labels = (issue.labels ?? []).map(labelName);
    const check = validateBrief(issue.body ?? "", { labels, openBlockers: issue.openBlockers });
    const ms = formatUntrustedLine(issue.milestone?.title ?? "No milestone");
    const status = check.ok ? "brief:ok" : `brief:invalid(${check.errors.length})`;
    console.log(`  #${issue.number} [${ms}] (${status}) ${formatUntrustedLine(issue.title)}`);
  }
}

function cmdIssue(numberArg: string | undefined) {
  const number = Number(numberArg);
  if (!Number.isInteger(number) || number < 1) {
    throw new Error(`Expected positive issue number, got: ${numberArg}`);
  }
  const trusted = loadTrustedAuthors();
  const slug = repoSlug();
  const issue = ghJson([
    "issue",
    "view",
    String(number),
    "--json",
    "number,title,state,url,labels,milestone,assignees,author,body,comments",
  ]);
  const access = evaluateIssueAccess(issue, trusted);
  if (!access.allowed) {
    throw new Error(`Refusing to read issue #${issue.number}: ${access.reason}`);
  }
  const labels = (issue.labels ?? []).map(labelName);
  const parent = getParentIssue(slug, number);
  const openBlockers = listOpenBlockers(slug, number);
  const blocking = listBlocking(slug, number);
  const check = validateBrief(issue.body ?? "", { labels, openBlockers });

  const nonce = createBoundaryNonce();
  console.log(`Issue #${issue.number}: ${formatUntrustedLine(issue.title)}`);
  console.log(`URL: ${issue.url}`);
  console.log(
    `State: ${issue.state} | Labels: ${labels.map(formatUntrustedLine).join(", ") || "(none)"}`,
  );
  console.log(`Milestone: ${formatUntrustedLine(issue.milestone?.title ?? "(none)")}`);
  console.log(`Parent: ${parent ? `#${parent.number}` : "(none)"}`);
  console.log(`Open blockers: ${openBlockers.map((b) => `#${b.number}`).join(", ") || "(none)"}`);
  console.log(
    `Blocking: ${blocking.map((b) => `#${b.number}(${b.state})`).join(", ") || "(none)"}`,
  );
  console.log(
    `Spec check: ${check.ok ? "PASS" : `FAIL (${check.errors.length} error(s))`} | Revision: ${check.summary.briefRevision ?? "?"} | Base: ${formatUntrustedLine(check.summary.baseCommit ?? "?")}`,
  );
  for (const error of check.errors) console.log(`  ERROR: ${formatUntrustedLine(error)}`);
  for (const warning of check.warnings) console.log(`  WARN: ${formatUntrustedLine(warning)}`);

  const { kept: trustedComments, skipped: skippedComments } = filterTrustedComments(
    issue.comments,
    trusted,
  );
  if (skippedComments > 0) {
    console.log(`Skipped ${skippedComments} non-allowlisted comment(s).`);
  }
  const checkpoints = trustedComments.filter((c) =>
    /^Issue\s+\d+\s+\/\s+brief\s+/m.test(c.body ?? ""),
  );
  if (checkpoints.length > 0) {
    const latest = checkpoints.at(-1);
    console.log(`\nLatest checkpoint (${formatUntrustedLine(latest.author?.login ?? "unknown")}):`);
    console.log(wrapUntrustedBlock("CHECKPOINT_COMMENT", latest.body.trim(), { nonce }));
  }

  console.log(`\n${wrapUntrustedBlock("ISSUE_BODY", issue.body ?? "", { nonce })}`);
}

function cmdSpecCheck(target: string | undefined, strictSha: boolean) {
  if (!target) {
    throw new Error("Usage: node scripts/issues.mts spec-check <issue-number-or-md-path>");
  }
  let body;
  let labels: string[] = [];
  let openBlockers: BlockingIssue[] = [];
  let labelDesc = target;

  if (/^\d+$/.test(target)) {
    const trusted = loadTrustedAuthors();
    const slug = repoSlug();
    const issue = ghJson(["issue", "view", target, "--json", "number,title,labels,author,body"]);
    const access = evaluateIssueAccess(issue, trusted);
    if (!access.allowed) {
      throw new Error(`Refusing to spec-check issue #${issue.number}: ${access.reason}`);
    }
    body = issue.body ?? "";
    labels = (issue.labels ?? []).map(labelName);
    openBlockers = listOpenBlockers(slug, issue.number);
    labelDesc = `#${issue.number} ${formatUntrustedLine(issue.title)}`;
  } else {
    if (!existsSync(target)) throw new Error(`Brief file not found: ${target}`);
    body = readFileSync(target, "utf8");
  }

  const result = validateBrief(body, { labels, openBlockers, strictSha: strictSha || undefined });
  console.log(`Spec check for ${labelDesc}: ${result.ok ? "PASS" : "FAIL"}`);
  console.log(
    `  Revision: ${result.summary.briefRevision ?? "?"} | Base commit: ${formatUntrustedLine(result.summary.baseCommit ?? "(unset)")} | ACs: ${result.summary.acceptanceIds.join(", ") || "(none)"}`,
  );
  for (const error of result.errors) console.error(`  ERROR: ${formatUntrustedLine(error)}`);
  for (const warning of result.warnings) console.log(`  WARN: ${formatUntrustedLine(warning)}`);
  if (!result.ok) process.exitCode = 1;
}

function cmdDecisions() {
  const trusted = loadTrustedAuthors();
  const slug = repoSlug();
  const rawItems =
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
      "number,title,milestone,updatedAt,url,labels,author",
    ]) ?? [];
  const items = [];
  let skipped = 0;
  for (const item of rawItems) {
    if (evaluateIssueAccess(item, trusted).allowed) items.push(item);
    else skipped += 1;
  }
  console.log(`Owner decisions pending in ${slug}: ${items.length}`);
  if (skipped > 0) console.log(`Skipped ${skipped} non-allowlisted or backlog issue(s).`);
  for (const item of items) {
    const blocking = listBlocking(slug, item.number);
    const blocked = blocking.map((b) => `#${b.number}`).join(", ") || "none";
    console.log(
      `  #${item.number} ${formatUntrustedLine(item.title)} | blocking: ${blocked} | ${item.url}`,
    );
  }
}

function cmdReview(numberArg: string | undefined) {
  const number = Number(numberArg);
  if (!Number.isInteger(number) || number < 1) {
    throw new Error(`Expected positive issue or PR number, got: ${numberArg}`);
  }
  const trusted = loadTrustedAuthors();
  const slug = repoSlug();
  const issue = ghJson([
    "issue",
    "view",
    String(number),
    "--json",
    "number,title,body,labels,author",
  ]);
  const issueAccess = evaluateIssueAccess(issue, trusted);
  if (!issueAccess.allowed) {
    throw new Error(`Refusing to review issue #${issue.number}: ${issueAccess.reason}`);
  }
  const rawPrs =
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
      "number,title,state,url,body,reviewDecision,statusCheckRollup,author,headRepositoryOwner,isCrossRepository",
    ]) ?? [];
  const prs = [];
  const [repoOwner] = slug.split("/");
  let skippedPrs = 0;
  for (const pr of rawPrs) {
    if (evaluatePullRequestAccess(pr, trusted, { repoOwner }).allowed) prs.push(pr);
    else skippedPrs += 1;
  }

  console.log(`Review status for ${slug}#${issue.number}: ${formatUntrustedLine(issue.title)}`);
  if (skippedPrs > 0) {
    console.log(`Skipped ${skippedPrs} external or non-allowlisted PR(s).`);
  }
  if (prs.length === 0) {
    console.log("  No allowlisted pull requests referencing this issue were found.");
    return;
  }
  for (const pr of prs) {
    const coverage = checkAcceptanceCoverage(issue.body ?? "", pr.body ?? "");
    const checks = pr.statusCheckRollup ?? [];
    const failed = checks.filter((c) =>
      ["FAILURE", "ERROR", "TIMED_OUT"].includes(c.conclusion ?? c.state ?? ""),
    );
    console.log(
      `  PR #${pr.number} (${pr.state}, review: ${pr.reviewDecision || "PENDING"}) ${formatUntrustedLine(pr.title)}`,
    );
    console.log(`    URL: ${pr.url}`);
    console.log(`    Checks: ${checks.length} total, ${failed.length} failed`);
    console.log(
      `    Acceptance coverage: ${coverage.covered.length}/${coverage.expected.length}${coverage.missing.length ? ` (missing: ${coverage.missing.join(", ")})` : ""}`,
    );
  }
}

function cmdPrReviews(numberArg: string | undefined) {
  const prNumber = Number(numberArg);
  if (!Number.isInteger(prNumber) || prNumber < 1) {
    throw new Error(`Expected positive PR number, got: ${numberArg}`);
  }
  const trusted = loadTrustedAuthors();
  const slug = repoSlug();
  const report = fetchSanitizedPrReviews({ slug, prNumber, ghJson, trusted });
  console.log(formatPrReviewsReport(report));
}

function cmdSyncConfig(apply: boolean) {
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

const isMain = process.argv[1]?.replaceAll("\\", "/").endsWith("/scripts/issues.mts");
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
    case "spec-check-env":
      cmdSpecCheck(process.env.target, flags.has("--strict-sha"));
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
    case "pr-reviews":
      cmdPrReviews(arg);
      break;
    case "pr-feedback":
    case "pr-warnings":
    case "pr-failures": {
      const prNumber = Number(arg);
      if (!Number.isSafeInteger(prNumber) || prNumber < 1) {
        throw new Error("Expected positive PR number");
      }
      const report = collectFeedback(
        { slug: repoSlug(), prNumber, ghJson, trusted: loadTrustedAuthors() },
        command,
      );
      console.log(flags.has("--json") ? JSON.stringify(report) : formatFeedback(report));
      break;
    }
    case "sync-config":
      cmdSyncConfig(flags.has("--apply"));
      break;
    default:
      throw new Error(
        "Expected command: backlog, next, issue <N>, spec-check <N|file>, decisions, review <N>, pr-reviews <N>, pr-feedback|pr-warnings|pr-failures <N> [--json], or sync-config [--apply]",
      );
  }
}
