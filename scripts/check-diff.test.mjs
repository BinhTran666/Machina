import assert from "node:assert/strict";
import test from "node:test";
import { planDiff } from "./check-diff.mjs";
import { discover } from "./ci/infra-tests.mjs";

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
    "scripts/skills.mjs",
    "scripts/tasks.mjs",
    "scripts/ci/deep/example.test.mjs",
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
    planDiff(["apps\\desktop\\src-tauri\\src\\lib.rs", "scripts/docs.mjs", "README.md"]),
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
    "scripts/bindings.mjs",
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
  const files = ["a.test.mjs", "nested/b.native.test.mjs"];
  assert.deepEqual(discover(files), files);
  assert.deepEqual(discover(files, { nodeOnly: true }), ["a.test.mjs"]);
});
