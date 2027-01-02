import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { nodeArgs } from "./node-runtime.mts";
import { findBrokenSkillReferences, hasLicenseNotice } from "./skills.mts";

test("hasLicenseNotice requires a non-empty LICENSE or LICENSE.txt file", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "machina-skill-lic-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  assert.equal(hasLicenseNotice(dir), false);
  writeFileSync(path.join(dir, "LICENSE"), "   \n");
  assert.equal(hasLicenseNotice(dir), false);
  writeFileSync(path.join(dir, "LICENSE"), "MIT License\n");
  assert.equal(hasLicenseNotice(dir), true);
});

test("findBrokenSkillReferences flags routes to omitted skills and accepts installed ones", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "machina-skill-ref-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  mkdirSync(path.join(root, "ask-emil"), { recursive: true });
  mkdirSync(path.join(root, "emil-design-eng"), { recursive: true });
  writeFileSync(
    path.join(root, "ask-emil", "SKILL.md"),
    "Use `/emil-design-eng` or `/gestures`.\n",
  );
  writeFileSync(
    path.join(root, "emil-design-eng", "SKILL.md"),
    "See ../missing-skill/SKILL.md and ../ask-emil/SKILL.md.\n",
  );

  const installed = new Set(["ask-emil", "emil-design-eng"]);
  const errors = findBrokenSkillReferences(root, installed);
  assert.equal(errors.length, 2);
  assert.ok(errors.some((e) => e.includes("/gestures")));
  assert.ok(errors.some((e) => e.includes("missing-skill")));
});

function workflowPaths() {
  return execFileSync(process.execPath, nodeArgs("scripts/skills.mts", "workflow"), {
    encoding: "utf8",
  })
    .trim()
    .split(/\s+/);
}

test("the /manger shortcut resolves to one local workflow", () => {
  const matches = workflowPaths().filter((file) => path.basename(path.dirname(file)) === "manger");
  assert.deepEqual(matches, [".agents/skills/manger/SKILL.md"]);
});

test("workflow discovery separates PR submission and feedback with a shared follow-up", () => {
  const paths = workflowPaths();
  for (const name of ["machina-fire-pr", "machina-fix-pr"]) {
    const entry = `.agents/skills/${name}/SKILL.md`;
    assert.ok(paths.includes(entry), entry);
    const body = readFileSync(entry, "utf8");
    assert.ok(body.includes("docs/development.md#15-minute-pr-heartbeat"));
  }
});

test("HTML decision brief template and worked ACP example are self-contained and complete", () => {
  for (const file of [
    "docs/decisions/decision-brief.template.html",
    "docs/decisions/examples/acp-provider-registration.html",
  ]) {
    const html = readFileSync(file, "utf8");
    assert.doesNotMatch(html, /<script\b/i, `${file} must not contain script tags`);
    assert.doesNotMatch(
      html,
      /(?:src|href)\s*=\s*["']https?:\/\//i,
      `${file} must not reference external URLs`,
    );
    assert.doesNotMatch(html, /@import\b|url\(\s*['"]?https?:/i, `${file} must stay offline`);
    assert.match(html, /<details\b/i, `${file} should use native details disclosure for depth`);
    for (const phrase of [
      "One decision question",
      "Cost of reversal",
      "Change amplification",
      "Stable boundaries",
      "Falsifiable verification plan",
      "After a real decision",
      "pending human",
    ]) {
      assert.ok(
        html.toLowerCase().includes(phrase.toLowerCase()),
        `${file} missing required section: ${phrase}`,
      );
    }
  }

  const example = readFileSync("docs/decisions/examples/acp-provider-registration.html", "utf8");
  for (const signal of [
    "#18 AC2",
    "#27 AC4",
    "Option A",
    "Option B",
    "Option C",
    "Live hot swapping",
    "four-name",
    "mock-only fifth provider",
  ]) {
    assert.ok(example.includes(signal), `ACP decision example missing: ${signal}`);
  }
});

test("Manager, planning, and issue/PR templates preserve parent architectural criteria and decision boundaries", () => {
  const manager = readFileSync(".agents/skills/manger/SKILL.md", "utf8");
  assert.ok(manager.includes("decision-brief.template.html"));
  assert.ok(manager.includes("acp-provider-registration.html"));
  assert.ok(manager.includes("Recommendation is never approval"));
  assert.ok(manager.includes("Routine engineering"));
  assert.ok(manager.includes("Consequential architecture"));

  const plan = readFileSync(".agents/skills/machina-plan/SKILL.md", "utf8");
  assert.ok(plan.includes("decision-brief.template.html"));
  assert.ok(plan.includes("four-name"));
  assert.ok(plan.includes("mock-only fifth provider"));

  for (const template of [
    ".github/ISSUE_TEMPLATE/brief.yml",
    ".github/PULL_REQUEST_TEMPLATE.md",
    "docs/github-issues-pilot.md",
  ]) {
    const content = readFileSync(template, "utf8");
    assert.ok(
      content.includes("Parent architectural criteria"),
      `${template} missing Parent architectural criteria`,
    );
    assert.ok(content.includes("N/A"), `${template} must keep routine tasks lightweight with N/A`);
  }
});
