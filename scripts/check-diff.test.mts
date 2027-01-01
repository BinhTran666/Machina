import assert from "node:assert/strict";
import test from "node:test";
import { classifyCiDocOrSkillPath, planDiff } from "./check-diff.mts";
import { discover } from "./ci/infra-tests.mts";

test("CI scoped allowlist accepts approved docs and inert skills and rejects executable skills or lockfile", () => {
  for (const allowed of [
    "README.md",
    "AGENTS.md",
    "apps/desktop/AGENTS.md",
    "docs/ci.md",
    "docs/decisions/README.md",
    ".agents/skills/manger/SKILL.md",
    ".agents/skills/manger/agents/openai.yaml",
    ".agents/skills/agent-client-protocol/metadata.json",
    ".agents/skills/manger/LICENSE",
    ".agents/skills/tauri-ipc/LICENSE.txt",
  ]) {
    assert.equal(classifyCiDocOrSkillPath(allowed).allowed, true, `Expected allowed: ${allowed}`);
  }

  for (const rejected of [
    ".agents/skills/mcp-builder/scripts/evaluation.py",
    ".agents/skills/diagnosing-bugs/scripts/hitl-loop.template.sh",
    ".agents/skills.lock.json",
    "docs/decisions/decision-brief.template.html",
    "docs/research/notes.md",
    ".github/workflows/ci.yml",
    "scripts/check-diff.mts",
  ]) {
    assert.equal(
      classifyCiDocOrSkillPath(rejected).allowed,
      false,
      `Expected rejected: ${rejected}`,
    );
  }

  assert.deepEqual(planDiff([".agents/skills/mcp-builder/scripts/evaluation.py"]).stages, [
    "policy",
    "rust",
    "web",
    "desktop-tests",
  ]);
});

test("documentation and skill metadata stay local even inside code directories", () => {
  assert.deepEqual(planDiff([]).stages, []);
  assert.deepEqual(planDiff(["crates/example/README.md"]).stages, ["guard", "navigation"]);
  assert.deepEqual(
    planDiff([".agents/skills/manger/agents/openai.yaml", ".agents/skills.lock.json"]).stages,
    ["guard", "navigation", "skills"],
  );
});

test("a skill, its catalog and the task runner combine without native or desktop stages", () => {
  const files = [
    "AGENTS.md",
    ".agents/skills/manger/SKILL.md",
    "scripts/skills.mts",
    "scripts/tasks.mts",
    "scripts/ci/deep/example.test.mts",
  ];
  assert.deepEqual(planDiff(files), {
    stages: ["guard", "navigation", "skills", "scripts"],
    rustFiles: [],
  });
});

test("styles, desktop behavior and native shell edits have distinct boundaries", () => {
  assert.deepEqual(planDiff(["apps/desktop/src/style.css"]).stages, ["guard", "web"]);
  assert.deepEqual(planDiff(["apps/desktop/src/main.tsx"]).stages, [
    "guard",
    "web",
    "desktop-tests",
  ]);
  assert.deepEqual(
    planDiff(["apps\\desktop\\src-tauri\\src\\lib.rs", "scripts/docs.mts", "README.md"]),
    {
      stages: ["guard", "navigation", "scripts", "rust"],
      rustFiles: ["apps/desktop/src-tauri/src/lib.rs"],
    },
  );
});

test("contract inputs cross the Rust and desktop boundary in either direction", () => {
  for (const file of [
    "crates/machina-ipc-protocol/src/lib.rs",
    "apps/desktop/src/bindings/bindings.ts",
    "tests/compatibility/session.json",
    "scripts/bindings.mts",
  ]) {
    const { stages } = planDiff([file]);
    for (const stage of ["bindings", "rust", "web", "desktop-tests"]) {
      assert.ok(stages.includes(stage), `${file} needs ${stage}`);
    }
  }
});

test("mixed paths keep every owner and unknown paths retain the full check", () => {
  const rust = "apps/daemon/src/main.rs";
  const changes = [rust, "apps/desktop/src/a.css", "apps/desktop/src/b.ts", rust];
  assert.deepEqual(planDiff(changes).stages, ["guard", "rust", "web", "desktop-tests"]);
  for (const unknown of ["future/input.json", "justfile", "pnpm-lock.yaml"]) {
    assert.deepEqual(planDiff([rust, unknown]).stages, ["policy", "rust", "web", "desktop-tests"]);
  }
});

test("native probes stay in full infrastructure discovery and out of Node-only runs", () => {
  const files = ["a.test.mts", "nested/b.native.test.mts"];
  assert.deepEqual(discover(files), files);
  assert.deepEqual(discover(files, { nodeOnly: true }), ["a.test.mts"]);
});
