import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { proseLines } from "./markdown.mts";

export const REQUIRED_SECTIONS = [
  "Outcome",
  "Grounding",
  "Boundaries",
  "Acceptance",
  "Verification",
  "Stop conditions",
];

const SECTION_ALIASES = new Map([
  ["outcome", "Outcome"],
  ["grounding", "Grounding"],
  ["boundaries", "Boundaries"],
  ["acceptance", "Acceptance"],
  ["acceptance criteria", "Acceptance"],
  ["verification", "Verification"],
  ["stop conditions", "Stop conditions"],
]);

const REPO_ROOT_FILES = new Set([
  "AGENTS.md",
  "CONTRIBUTING.md",
  "Cargo.lock",
  "Cargo.toml",
  "LICENSE",
  "README.md",
  "SECURITY.md",
  "THIRD_PARTY_NOTICES.md",
  ".oxfmtrc.json",
  ".oxlintrc.json",
  "oxlint.design-system.json",
  "clippy.toml",
  "deny.toml",
  "justfile",
  "package.json",
  "pnpm-workspace.yaml",
  "rust-toolchain.toml",
]);

const REPO_DIR_PREFIXES = [
  "apps/",
  "crates/",
  "docs/",
  "scripts/",
  "tests/",
  ".github/",
  ".agents/",
];

export function parseSections(markdown: string): Map<string, string> {
  const lines = markdown.replaceAll("\r\n", "\n").split("\n");
  const sections = new Map<string, string>();
  let current: string | undefined;
  let buffer: string[] = [];

  const flush = () => {
    if (current) sections.set(current, buffer.join("\n").trim());
  };

  for (const [, line] of proseLines(lines)) {
    const match = /^ {0,3}#{2,3}\s+(.+?)\s*#*$/.exec(line);
    if (match) {
      flush();
      const rawName = match[1].trim();
      current = SECTION_ALIASES.get(rawName.toLowerCase()) ?? rawName;
      buffer = [];
      continue;
    }
    if (current) buffer.push(line);
  }
  flush();
  return sections;
}

export function extractAcceptanceIds(text: string): { ids: string[]; duplicates: string[] } {
  const ids: string[] = [];
  const duplicates = new Set<string>();
  const seen = new Set<string>();
  for (const rawLine of text.replaceAll("\r\n", "\n").split("\n")) {
    const line = rawLine.trim();
    const match = /^(?:[-*]\s*|\|\s*)?(?:\*\*)?(AC\d+)(?:\*\*)?(?=\s*(?:[:—–-]|\||$))/.exec(line);
    if (!match) continue;
    const id = match[1];
    if (seen.has(id)) duplicates.add(id);
    else {
      seen.add(id);
      ids.push(id);
    }
  }
  return { ids, duplicates: [...duplicates] };
}

export function extractGroundedPaths(groundingText: string): string[] {
  const paths = new Set<string>();
  for (const [, token] of groundingText.matchAll(/`([^`\n]+)`/g)) {
    const cleaned = token
      .trim()
      .replace(/^\.\//, "")
      .replace(/(?:#L\d+(?:-L\d+)?|:\d+(?::\d+)?)$/, "")
      .replace(/\/$/, "");
    if (!cleaned || cleaned.includes(" ") || cleaned.includes("*") || cleaned.includes("<")) {
      continue;
    }
    if (
      REPO_ROOT_FILES.has(cleaned) ||
      REPO_DIR_PREFIXES.some((prefix) => cleaned.startsWith(prefix))
    ) {
      paths.add(cleaned);
    }
  }
  return [...paths];
}

function defaultVerifyCommit(sha) {
  try {
    execFileSync("git", ["rev-parse", "--verify", "--quiet", `${sha}^{commit}`], {
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
}

function isEmptySection(content) {
  if (!content) return true;
  const trimmed = content.trim();
  return trimmed.length === 0 || /^_no response_$/i.test(trimmed);
}

type BriefValidationOptions = {
  labels?: string[];
  openBlockers?: Array<{ number: number; title?: string }>;
  strictSha?: boolean;
  checkPathExists?: (path: string) => boolean;
  verifyCommit?: (sha: string) => boolean;
};

export function validateBrief(markdown: string, options: BriefValidationOptions = {}) {
  const errors: string[] = [];
  const warnings: string[] = [];
  const sections = parseSections(markdown);
  const labels = options.labels ?? [];
  const openBlockers = options.openBlockers ?? [];
  const stateLabels = labels.filter((label) => label.startsWith("state:"));
  const isReady = stateLabels.includes("state:ready");
  const strictSha = options.strictSha ?? isReady;
  const checkPathExists = options.checkPathExists ?? existsSync;
  const verifyCommit = options.verifyCommit ?? defaultVerifyCommit;

  if (stateLabels.length > 1) {
    errors.push(`Multiple workflow state labels present: ${stateLabels.join(", ")}`);
  }
  if (isReady && openBlockers.length > 0) {
    const list = openBlockers.map((b) => `#${b.number}`).join(", ");
    errors.push(`Issue is labeled state:ready while blocked by open issues: ${list}`);
  }

  for (const name of REQUIRED_SECTIONS) {
    if (isEmptySection(sections.get(name))) {
      errors.push(`Missing or empty required section: ## ${name}`);
    }
  }

  const grounding = sections.get("Grounding") ?? "";
  const revMatch = /Brief revision\s*[:|]\s*(\d+)/i.exec(grounding);
  const briefRevision = revMatch ? Number(revMatch[1]) : undefined;
  if (!briefRevision || briefRevision < 1) {
    errors.push(
      "Grounding must specify a positive integer Brief revision (e.g. Brief revision: 1)",
    );
  }

  const shaMatch = /(?:Base|Checked) commit\s*[:|]\s*`?([^\s`|]+)`?/i.exec(grounding);
  const baseCommit = shaMatch?.[1];
  if (!baseCommit || /^<.*>$|^tbd$|^none$/i.test(baseCommit)) {
    const message = "Grounding does not specify a concrete Base commit SHA";
    if (strictSha) errors.push(message);
    else warnings.push(message);
  } else if (!/^[0-9a-f]{7,40}$/i.test(baseCommit)) {
    errors.push(`Invalid Base commit SHA format in Grounding: ${baseCommit}`);
  } else if (!verifyCommit(baseCommit)) {
    errors.push(`Base commit SHA not found in local repository: ${baseCommit}`);
  }

  const unresolvedMatch = /Unresolved decisions\s*[:|]\s*(.+)/i.exec(grounding);
  const unresolvedText = unresolvedMatch?.[1]?.trim();
  if (isReady && unresolvedText && !/^(?:none|n\/a|-|cleared|resolved)\.?$/i.test(unresolvedText)) {
    errors.push(`Issue cannot be state:ready with unresolved decisions: ${unresolvedText}`);
  }

  const groundedPaths = extractGroundedPaths(grounding);
  for (const path of groundedPaths) {
    if (path.includes("\\") || path.includes(":") || path.split("/").includes("..")) {
      errors.push("Grounding paths must stay within the checkout and use forward slashes.");
    } else if (!checkPathExists(path)) {
      errors.push(`Grounding references a path that does not exist in checkout: ${path}`);
    }
  }

  const acceptance = sections.get("Acceptance") ?? "";
  const { ids: acceptanceIds, duplicates } = extractAcceptanceIds(acceptance);
  if (duplicates.length > 0) {
    errors.push(`Duplicate acceptance criterion IDs: ${duplicates.join(", ")}`);
  }
  if (acceptanceIds.length < 2) {
    errors.push(
      `Acceptance must define at least 2 criteria (AC1, AC2, ...); found ${acceptanceIds.length}`,
    );
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    summary: {
      sections: [...sections.keys()],
      briefRevision,
      baseCommit,
      acceptanceIds,
      groundedPaths,
    },
  };
}

export function checkAcceptanceCoverage(issueBody: string, prBody: string) {
  const acceptance = parseSections(issueBody).get("Acceptance") ?? issueBody;
  const { ids: expected } = extractAcceptanceIds(acceptance);
  const covered = [];
  const missing = [];
  for (const id of expected) {
    const pattern = new RegExp(`\\b${id}\\b`);
    if (pattern.test(prBody)) covered.push(id);
    else missing.push(id);
  }
  return { expected, covered, missing, ok: expected.length > 0 && missing.length === 0 };
}
