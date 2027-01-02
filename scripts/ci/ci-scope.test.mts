import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  classifyCiEvent,
  classifyGitRawDiff,
  formatScopeSummary,
  parseGitRawDiff,
} from "./ci-scope.mts";

function initGitRepo(t: test.TestContext) {
  const dir = mkdtempSync(path.join(tmpdir(), "machina-ci-scope-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  git("init");
  git("config", "user.name", "Test User");
  git("config", "user.email", "test@example.com");
  git("config", "core.autocrlf", "false");
  return { dir, git };
}

function writeRepoFile(dir: string, relPath: string, content: string) {
  const full = path.join(dir, relPath);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

test("pure documentation, AGENTS.md, and inert skill metadata PRs classify as docs-skills", (t) => {
  const { dir, git } = initGitRepo(t);
  writeRepoFile(dir, "README.md", "# Base\n");
  writeRepoFile(dir, "AGENTS.md", "# Agents\n");
  writeRepoFile(dir, "docs/ci.md", "# CI\n");
  writeRepoFile(dir, "apps/desktop/AGENTS.md", "# Desktop\n");
  writeRepoFile(dir, ".agents/skills/manger/SKILL.md", "---\nname: manger\n---\n");
  writeRepoFile(dir, ".agents/skills/manger/agents/openai.yaml", "interface: {}\n");
  writeRepoFile(dir, ".agents/skills/agent-client-protocol/metadata.json", "{}\n");
  writeRepoFile(dir, ".agents/skills/manger/LICENSE", "MIT\n");
  git("add", "-A");
  git("commit", "-m", "base");
  const baseSha = git("rev-parse", "HEAD");

  writeRepoFile(dir, "README.md", "# Updated\n");
  writeRepoFile(dir, "docs/ci.md", "# CI updated\n");
  writeRepoFile(dir, "apps/desktop/AGENTS.md", "# Desktop updated\n");
  writeRepoFile(dir, ".agents/skills/manger/SKILL.md", "---\nname: manger\n---\nUpdated\n");
  writeRepoFile(dir, ".agents/skills/manger/agents/openai.yaml", "interface:\n  display_name: M\n");
  writeRepoFile(dir, ".agents/skills/agent-client-protocol/metadata.json", '{"v": 1}\n');
  writeRepoFile(dir, ".agents/skills/manger/LICENSE", "MIT License\n");
  git("add", "-A");
  git("commit", "-m", "docs and skills");
  const headSha = git("rev-parse", "HEAD");

  const decision = classifyCiEvent({
    eventName: "pull_request",
    baseSha,
    headSha,
    repoDir: dir,
  });
  assert.equal(decision.mode, "docs-skills");
  assert.equal(decision.reason, "docs-and-inert-skills-only");
  assert.equal(decision.changedCount, 7);
  assert.match(formatScopeSummary(decision), /\*\*docs-skills\*\*/);
});

test("non-pull_request events always classify as full even for docs-only diffs", (t) => {
  const { dir, git } = initGitRepo(t);
  writeRepoFile(dir, "README.md", "# Base\n");
  git("add", "-A");
  git("commit", "-m", "base");
  const baseSha = git("rev-parse", "HEAD");

  writeRepoFile(dir, "README.md", "# Updated\n");
  git("add", "-A");
  git("commit", "-m", "readme");
  const headSha = git("rev-parse", "HEAD");

  for (const eventName of ["push", "merge_group", "workflow_dispatch", "schedule", ""]) {
    const decision = classifyCiEvent({ eventName, baseSha, headSha, repoDir: dir });
    assert.equal(decision.mode, "full", `Expected full for event ${eventName}`);
    assert.equal(decision.reason, "non-pull-request-event");
  }
});

test("executable skills, CI definitions, trust inputs, manifests, HTML, and product code require full", () => {
  const mustBeFull = [
    ".agents/skills/mcp-builder/scripts/evaluation.py",
    ".agents/skills/diagnosing-bugs/scripts/hitl-loop.template.sh",
    ".agents/skills/manger/scripts/helper.md",
    ".agents/skills/manger/run.sh",
    ".agents/skills.lock.json",
    ".github/workflows/ci.yml",
    ".github/trusted-authors.json",
    ".github/security-exceptions.json",
    ".github/ISSUE_TEMPLATE/brief.yml",
    ".github/PULL_REQUEST_TEMPLATE.md",
    ".semgrep/machina.yml",
    ".gitleaks.toml",
    "scripts/ci/ci-scope.mts",
    "scripts/check-diff.mts",
    "Cargo.toml",
    "Cargo.lock",
    "package.json",
    "pnpm-lock.yaml",
    "justfile",
    "docs/decisions/decision-brief.template.html",
    "docs/research/private.md",
    "apps/daemon/src/lib.rs",
    "apps/desktop/src/main.tsx",
    "crates/machina-ipc-protocol/src/lib.rs",
    "unknown-file.txt",
  ];

  for (const file of mustBeFull) {
    const raw = `:100644 100644 aaaaaaa bbbbbbb M\0${file}\0`;
    const decision = classifyGitRawDiff(raw);
    assert.equal(decision.mode, "full", `Expected full for ${file}`);
  }
});

test("mixed changes with one doc file and one non-doc file force full", () => {
  const raw =
    ":100644 100644 aaaaaaa bbbbbbb M\0README.md\0" +
    ":100644 100644 ccccccc ddddddd M\0scripts/ci/ci-scope.mts\0";
  const decision = classifyGitRawDiff(raw);
  assert.equal(decision.mode, "full");
  assert.equal(decision.reason, "requires-full-ci");
  assert.ok(decision.fullTriggers.includes("scripts/ci/ci-scope.mts"));
});

test("both sides of renames and deletions are evaluated", (t) => {
  const { dir, git } = initGitRepo(t);
  writeRepoFile(dir, "README.md", "# Base\n");
  writeRepoFile(dir, "scripts/legacy.mts", "export const x = 1;\n");
  git("add", "-A");
  git("commit", "-m", "base");
  const baseSha = git("rev-parse", "HEAD");

  // Rename script -> docs markdown (deletion side is a script!)
  mkdirSync(path.join(dir, "docs"), { recursive: true });
  git("mv", "scripts/legacy.mts", "docs/legacy.md");
  git("commit", "-m", "move script to docs");
  const renamedSha = git("rev-parse", "HEAD");

  const decision = classifyCiEvent({
    eventName: "pull_request",
    baseSha,
    headSha: renamedSha,
    repoDir: dir,
  });
  assert.equal(decision.mode, "full");
  assert.ok(decision.fullTriggers.includes("scripts/legacy.mts"));

  // Parser also handles raw R/C records with two paths defensively.
  const renameRaw = ":100644 100644 aaaaaaa bbbbbbb R100\0README.md\0scripts/new.mts\0";
  const renameDecision = classifyGitRawDiff(renameRaw);
  assert.equal(renameDecision.mode, "full");
  assert.ok(renameDecision.fullTriggers.includes("scripts/new.mts"));

  // Pure doc deletion remains docs-skills.
  unlinkSync(path.join(dir, "docs/legacy.md"));
  git("add", "-A");
  git("commit", "-m", "delete doc");
  const deleteDocSha = git("rev-parse", "HEAD");
  const deleteDocDecision = classifyCiEvent({
    eventName: "pull_request",
    baseSha: renamedSha,
    headSha: deleteDocSha,
    repoDir: dir,
  });
  assert.equal(deleteDocDecision.mode, "docs-skills");
});

test("unsafe git entries (executable bit, symlink, submodule, typechange, bad path) force full", () => {
  const unsafeRawCases = [
    ":100644 100755 aaaaaaa bbbbbbb M\0README.md\0",
    ":000000 100755 0000000 bbbbbbb A\0.agents/skills/manger/SKILL.md\0",
    ":000000 120000 0000000 bbbbbbb A\0docs/link.md\0",
    ":000000 160000 0000000 bbbbbbb A\0docs/sub\0",
    ":100644 120000 aaaaaaa bbbbbbb T\0README.md\0",
    ":100644 100644 aaaaaaa bbbbbbb M\0docs/../README.md\0",
    ":100644 100644 aaaaaaa bbbbbbb M\0docs\\ci.md\0",
    ":100644 100644 aaaaaaa bbbbbbb M\0docs/stream:alt.md\0",
  ];
  for (const raw of unsafeRawCases) {
    const decision = classifyGitRawDiff(raw);
    assert.equal(decision.mode, "full", `Expected full for unsafe entry: ${raw}`);
    assert.equal(decision.reason, "unsafe-git-entry");
  }
});

test("empty diff, malformed diff, and missing/unknown refs fail closed to full", (t) => {
  assert.equal(classifyGitRawDiff("").mode, "full");
  assert.equal(classifyGitRawDiff("").reason, "empty-diff");
  assert.equal(parseGitRawDiff("not-a-raw-diff").ok, false);
  assert.equal(classifyGitRawDiff("not-a-raw-diff").mode, "full");
  assert.equal(classifyGitRawDiff("not-a-raw-diff").reason, "invalid-diff");

  const { dir, git } = initGitRepo(t);
  writeRepoFile(dir, "README.md", "# Base\n");
  git("add", "-A");
  git("commit", "-m", "base");
  const baseSha = git("rev-parse", "HEAD");

  for (const [base, head] of [
    ["", baseSha],
    [baseSha, ""],
    ["0".repeat(40), baseSha],
    ["not-a-sha", baseSha],
    ["1".repeat(40), baseSha],
    [baseSha, "2".repeat(40)],
    [baseSha, baseSha],
  ]) {
    const decision = classifyCiEvent({
      eventName: "pull_request",
      baseSha: base,
      headSha: head,
      repoDir: dir,
    });
    assert.equal(decision.mode, "full", `Expected full for (${base}, ${head})`);
  }
});

test("PR merge commit with unrelated base Rust commit stays docs-skills while merge code edit forces full", (t) => {
  const { dir, git } = initGitRepo(t);
  writeRepoFile(dir, "README.md", "# Base\n");
  writeRepoFile(dir, "crates/core/src/lib.rs", "pub fn v() -> u32 { 1 }\n");
  git("add", "-A");
  git("commit", "-m", "base");
  git("branch", "-M", "main");

  // PR branch edits only README.md
  git("checkout", "-b", "pr-docs");
  writeRepoFile(dir, "README.md", "# Docs update\n");
  git("add", "-A");
  git("commit", "-m", "docs change");
  const headSha = git("rev-parse", "HEAD");

  // Meanwhile main advances with a Rust change
  git("checkout", "main");
  writeRepoFile(dir, "crates/core/src/lib.rs", "pub fn v() -> u32 { 2 }\n");
  git("add", "-A");
  git("commit", "-m", "main rust change");
  const baseSha = git("rev-parse", "HEAD");

  // Synthetic GitHub PR merge commit: parents are (baseSha, headSha)
  git("checkout", "--detach", baseSha);
  git("merge", "--no-ff", "-m", "PR merge", headSha);

  const cleanMerge = classifyCiEvent({
    eventName: "pull_request",
    baseSha,
    headSha,
    repoDir: dir,
  });
  assert.equal(cleanMerge.mode, "docs-skills");

  // Evil merge commit that also modifies Rust during merge must force full
  writeRepoFile(dir, "crates/core/src/lib.rs", "pub fn v() -> u32 { 999 }\n");
  git("add", "-A");
  git("commit", "--amend", "--no-edit");
  const evilMerge = classifyCiEvent({
    eventName: "pull_request",
    baseSha,
    headSha,
    repoDir: dir,
  });
  assert.equal(evilMerge.mode, "full");
  assert.ok(evilMerge.fullTriggers.includes("crates/core/src/lib.rs"));
});

test("unrelated checkout HEAD, swapped merge parents, and shallow clones fail closed to full", (t) => {
  const { dir, git } = initGitRepo(t);
  writeRepoFile(dir, "README.md", "# Base\n");
  git("add", "-A");
  git("commit", "-m", "base");
  const baseSha = git("rev-parse", "HEAD");

  writeRepoFile(dir, "README.md", "# Docs only\n");
  git("add", "-A");
  git("commit", "-m", "docs change");
  const docsHeadSha = git("rev-parse", "HEAD");

  // Advance checkout HEAD to an unrelated commit
  writeRepoFile(dir, "apps/daemon/src/lib.rs", "// unrelated\n");
  git("add", "-A");
  git("commit", "-m", "unrelated head");

  const unrelated = classifyCiEvent({
    eventName: "pull_request",
    baseSha,
    headSha: docsHeadSha,
    repoDir: dir,
  });
  assert.equal(unrelated.mode, "full");
  assert.equal(unrelated.reason, "checkout-head-mismatch");

  // Swapped merge parents (headSha as first parent, baseSha as second) must fail closed
  git("checkout", "-b", "branch-a", baseSha);
  writeRepoFile(dir, "docs/a.md", "# A\n");
  git("add", "-A");
  git("commit", "-m", "a");
  const aSha = git("rev-parse", "HEAD");

  git("checkout", "-b", "branch-b", baseSha);
  writeRepoFile(dir, "docs/b.md", "# B\n");
  git("add", "-A");
  git("commit", "-m", "b");
  const bSha = git("rev-parse", "HEAD");

  git("checkout", "--detach", bSha);
  git("merge", "--no-ff", "-m", "swapped parents", aSha);
  const swapped = classifyCiEvent({
    eventName: "pull_request",
    baseSha: aSha,
    headSha: bSha,
    repoDir: dir,
  });
  assert.equal(swapped.mode, "full");
  assert.equal(swapped.reason, "checkout-head-mismatch");

  // Shallow clone must fail closed to full
  const shallowDir = mkdtempSync(path.join(tmpdir(), "machina-ci-shallow-"));
  t.after(() => rmSync(shallowDir, { recursive: true, force: true }));
  execFileSync(
    "git",
    ["clone", "--depth", "1", `file://${dir.replaceAll("\\", "/")}`, shallowDir],
    {
      stdio: "ignore",
    },
  );
  const shallowHead = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: shallowDir,
    encoding: "utf8",
  }).trim();
  const shallowDecision = classifyCiEvent({
    eventName: "pull_request",
    baseSha,
    headSha: shallowHead,
    repoDir: shallowDir,
  });
  assert.equal(shallowDecision.mode, "full");
  assert.equal(shallowDecision.reason, "shallow-repository");
});

test("step summary never echoes raw untrusted file paths", () => {
  const secretPath = "scripts/UNTRUSTED_INJECTION_MARKER_PATH.mts";
  const decision = classifyGitRawDiff(`:100644 100644 aaaaaaa bbbbbbb M\0${secretPath}\0`);
  assert.equal(decision.mode, "full");
  const summary = formatScopeSummary(decision);
  assert.doesNotMatch(summary, /UNTRUSTED_INJECTION_MARKER_PATH/);
  assert.match(summary, /Full-CI trigger count: 1/);
});
