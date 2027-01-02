import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { classifyCiDocOrSkillPath, isSafeRepoPath } from "../check-diff.mts";

export type CiMode = "full" | "docs-skills";

export type GitRawEntry = {
  oldMode: string;
  newMode: string;
  status: string;
  paths: string[];
};

export type CiScopeDecision = {
  mode: CiMode;
  reason: string;
  eventName: string;
  changedCount: number;
  fullTriggers: string[];
};

const FULL_SHA_RE = /^[0-9a-f]{40}$/i;
const RAW_META_RE = /^:([0-7]{6}) ([0-7]{6}) [0-9a-f]+ [0-9a-f]+ ([A-Z][0-9]*)$/;
const SAFE_MODES = new Set(["000000", "100644"]);
const ALLOWED_STATUS_LETTERS = new Set(["A", "M", "D", "R", "C"]);

function isValidCommitSha(sha: string | undefined): sha is string {
  return Boolean(sha && FULL_SHA_RE.test(sha) && !/^0+$/.test(sha));
}

export function parseGitRawDiff(raw: string): { ok: boolean; entries: GitRawEntry[] } {
  if (raw.length === 0) return { ok: true, entries: [] };
  const tokens = raw.split("\0");
  if (tokens.at(-1) !== "") return { ok: false, entries: [] };
  tokens.pop();

  const entries: GitRawEntry[] = [];
  let i = 0;
  while (i < tokens.length) {
    const match = RAW_META_RE.exec(tokens[i]);
    if (!match) return { ok: false, entries: [] };
    const [, oldMode, newMode, status] = match;
    const pathCount = status.startsWith("R") || status.startsWith("C") ? 2 : 1;
    if (i + pathCount >= tokens.length) return { ok: false, entries: [] };
    entries.push({ oldMode, newMode, status, paths: tokens.slice(i + 1, i + 1 + pathCount) });
    i += 1 + pathCount;
  }
  return { ok: true, entries };
}

function isUnsafeEntry(entry: GitRawEntry): boolean {
  const statusLetter = entry.status[0] ?? "";
  if (!ALLOWED_STATUS_LETTERS.has(statusLetter)) return true;
  if (!SAFE_MODES.has(entry.oldMode) || !SAFE_MODES.has(entry.newMode)) return true;
  return entry.paths.some((p) => !isSafeRepoPath(p));
}

export function classifyGitRawDiff(raw: string, eventName = "pull_request"): CiScopeDecision {
  const parsed = parseGitRawDiff(raw);
  if (!parsed.ok) {
    return { mode: "full", reason: "invalid-diff", eventName, changedCount: 0, fullTriggers: [] };
  }
  return classifyGitEntries(parsed.entries, eventName);
}

export function classifyGitEntries(
  entries: GitRawEntry[],
  eventName = "pull_request",
): CiScopeDecision {
  if (entries.length === 0) {
    return { mode: "full", reason: "empty-diff", eventName, changedCount: 0, fullTriggers: [] };
  }
  const allPaths = new Set<string>();
  const fullTriggers = new Set<string>();
  let unsafe = false;

  for (const entry of entries) {
    for (const filePath of entry.paths) allPaths.add(filePath);
    if (isUnsafeEntry(entry)) {
      unsafe = true;
      for (const filePath of entry.paths) fullTriggers.add(filePath);
      continue;
    }
    for (const filePath of entry.paths) {
      if (!classifyCiDocOrSkillPath(filePath).allowed) fullTriggers.add(filePath);
    }
  }

  if (unsafe) {
    return {
      mode: "full",
      reason: "unsafe-git-entry",
      eventName,
      changedCount: allPaths.size,
      fullTriggers: [...fullTriggers].sort(),
    };
  }
  if (fullTriggers.size > 0) {
    return {
      mode: "full",
      reason: "requires-full-ci",
      eventName,
      changedCount: allPaths.size,
      fullTriggers: [...fullTriggers].sort(),
    };
  }
  return {
    mode: "docs-skills",
    reason: "docs-and-inert-skills-only",
    eventName,
    changedCount: allPaths.size,
    fullTriggers: [],
  };
}

function runGit(repoDir: string, args: string[]): { ok: boolean; stdout: string } {
  try {
    const stdout = execFileSync("git", args, {
      cwd: repoDir,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { ok: true, stdout };
  } catch {
    // reason: git ref/diff failures must fail closed to full CI rather than crashing silently
    return { ok: false, stdout: "" };
  }
}

function fullFallback(eventName: string, reason: string): CiScopeDecision {
  return { mode: "full", reason, eventName, changedCount: 0, fullTriggers: [] };
}

function verifyCheckoutHead(
  repoDir: string,
  baseSha: string,
  headSha: string,
): { ok: boolean; reason?: string } {
  const shallow = runGit(repoDir, ["rev-parse", "--is-shallow-repository"]);
  if (!shallow.ok || shallow.stdout.trim() !== "false") {
    return { ok: false, reason: "shallow-repository" };
  }
  const headRes = runGit(repoDir, ["rev-parse", "--verify", "HEAD^{commit}"]);
  const checkoutHead = headRes.stdout.trim().toLowerCase();
  if (!headRes.ok || !isValidCommitSha(checkoutHead)) {
    return { ok: false, reason: "invalid-checkout-head" };
  }
  const normBase = baseSha.toLowerCase();
  const normHead = headSha.toLowerCase();
  if (checkoutHead === normHead) return { ok: true };

  const parentsRes = runGit(repoDir, ["rev-list", "--parents", "-n", "1", "HEAD"]);
  const parents = parentsRes.ok ? parentsRes.stdout.trim().toLowerCase().split(/\s+/).slice(1) : [];
  if (parents.length === 2 && parents[0] === normBase && parents[1] === normHead) {
    return { ok: true };
  }
  return { ok: false, reason: "checkout-head-mismatch" };
}

function diffEntriesBetween(
  repoDir: string,
  fromRef: string,
  toRef: string,
): { ok: boolean; reason?: string; entries: GitRawEntry[] } {
  const diff = runGit(repoDir, ["diff", "--raw", "--no-renames", "-z", fromRef, toRef]);
  if (!diff.ok) return { ok: false, reason: "git-diff-failed", entries: [] };
  const parsed = parseGitRawDiff(diff.stdout);
  if (!parsed.ok) return { ok: false, reason: "invalid-diff", entries: [] };
  if (parsed.entries.length === 0) return { ok: false, reason: "empty-diff", entries: [] };
  return { ok: true, entries: parsed.entries };
}

function collectEventEntries(
  repoDir: string,
  baseSha: string,
  headSha: string,
): { ok: boolean; reason?: string; entries: GitRawEntry[] } {
  const mergeBaseRes = runGit(repoDir, ["merge-base", "--all", baseSha, headSha]);
  const mergeBases = mergeBaseRes.ok
    ? mergeBaseRes.stdout
        .trim()
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
    : [];
  if (mergeBases.length !== 1 || !isValidCommitSha(mergeBases[0])) {
    return { ok: false, reason: "ambiguous-merge-base", entries: [] };
  }
  const prDiff = diffEntriesBetween(repoDir, mergeBases[0], headSha);
  if (!prDiff.ok) return prDiff;

  const checkoutDiff = diffEntriesBetween(repoDir, baseSha, "HEAD");
  if (!checkoutDiff.ok) return checkoutDiff;

  return { ok: true, entries: [...prDiff.entries, ...checkoutDiff.entries] };
}

export function classifyCiEvent(options: {
  eventName: string;
  baseSha?: string;
  headSha?: string;
  repoDir?: string;
}): CiScopeDecision {
  const { eventName, baseSha, headSha, repoDir = process.cwd() } = options;
  if (eventName !== "pull_request") return fullFallback(eventName, "non-pull-request-event");
  if (!isValidCommitSha(baseSha)) return fullFallback(eventName, "invalid-base-sha");
  if (!isValidCommitSha(headSha)) return fullFallback(eventName, "invalid-head-sha");
  if (baseSha.toLowerCase() === headSha.toLowerCase()) {
    return fullFallback(eventName, "empty-diff");
  }
  const headCheck = verifyCheckoutHead(repoDir, baseSha, headSha);
  if (!headCheck.ok) return fullFallback(eventName, headCheck.reason ?? "checkout-head-mismatch");
  if (!runGit(repoDir, ["cat-file", "-e", `${baseSha}^{commit}`]).ok) {
    return fullFallback(eventName, "missing-base-ref");
  }
  if (!runGit(repoDir, ["cat-file", "-e", `${headSha}^{commit}`]).ok) {
    return fullFallback(eventName, "missing-head-ref");
  }
  const collected = collectEventEntries(repoDir, baseSha, headSha);
  if (!collected.ok) return fullFallback(eventName, collected.reason ?? "invalid-diff");
  return classifyGitEntries(collected.entries, eventName);
}

export function formatScopeSummary(decision: CiScopeDecision): string {
  const safeEvent = /^[a-z_]+$/.test(decision.eventName) ? decision.eventName : "unknown";
  const lines = [
    "## CI Scope Decision",
    "",
    `- Mode: **${decision.mode}**`,
    `- Event: \`${safeEvent}\``,
    `- Reason: \`${decision.reason}\``,
    `- Changed paths inspected: ${decision.changedCount}`,
  ];
  if (decision.mode === "docs-skills") {
    lines.push(
      "- Executed checks: `Fast Checks (Linux)`, `Security Scanning (Linux)`, `CI Scope (Linux)`, `CI required`, plus scoped outcome verification on each `verify` OS leg and `dependencies`.",
      "- Omitted expensive steps: native Rust/Tauri builds, Playwright browser matrix, and dependency audits (not affected by approved docs and inert skill metadata).",
    );
  } else {
    lines.push(
      "- Executed checks: full CI across `Fast Checks (Linux)`, 3-OS `verify` matrix, `dependencies`, `Security Scanning (Linux)`, and `CI required`.",
    );
    if (decision.fullTriggers.length > 0) {
      lines.push(`- Full-CI trigger count: ${decision.fullTriggers.length}`);
    }
  }
  lines.push("");
  return lines.join("\n");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const decision = classifyCiEvent({
    eventName: process.env.GITHUB_EVENT_NAME ?? "",
    baseSha: process.env.CI_BASE_SHA,
    headSha: process.env.CI_HEAD_SHA,
    repoDir: process.env.CI_REPO_DIR ?? process.cwd(),
  });
  const summary = formatScopeSummary(decision);
  console.log(summary);
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      `mode=${decision.mode}\nreason=${decision.reason}\nchanged_count=${decision.changedCount}\n`,
    );
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
  }
}
