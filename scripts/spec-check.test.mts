import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { computeTrackerSyncPlan, selectExecutableIssues } from "./issues.mts";
import { checkAcceptanceCoverage, validateBrief } from "./spec-check.mts";

test("the planning guide's draft becomes a valid ready brief with a concrete base", () => {
  const guide = readFileSync("docs/github-issues-pilot.md", "utf8").replaceAll("\r\n", "\n");
  const draft = guide
    .split("```md\n")
    .find((block) => block.startsWith("## Outcome\n"))
    ?.split("```")[0];
  assert.ok(draft, "Missing implementation brief template");
  const ready = { labels: ["state:ready"], verifyCommit: (sha) => sha === "735e71c" };
  assert.equal(validateBrief(draft, ready).ok, false);
  const result = validateBrief(draft.replace("<SHA>", "735e71c"), ready);
  assert.equal(result.ok, true, result.errors.join("; "));
});

const VALID_BRIEF = `
## Outcome
An incompatible client cannot execute a daemon operation.

## Grounding
- Brief revision: 1
- Base commit: 735e71c
- Affected hosts: WIN, WSL, MAC, LNX
- Starting paths: \`crates/machina-ipc-protocol/src/lib.rs\`, \`apps/daemon/src/main.rs\`
- Unresolved decisions: None

## Boundaries
- In scope: in-process protocol admission check
- Excluded: socket listener, authentication, UI rendering

## Acceptance
- AC1 — Compatible protocol 1 reaches the handler once.
- AC2 — Unsupported protocol 0 or 2 returns incompatibility and invokes handler zero times.
- AC3 — Subsequent valid protocol 1 succeeds after rejection.

## Verification
- Existing command: \`cargo test --locked -p machina-ipc-protocol --test contract\`
- Proposed new test file: \`crates/machina-ipc-protocol/tests/admission_new.rs\`

## Stop conditions
- Escalate if compatibility policy changes from exact version matching.
`;

test("valid brief with grounded repository paths passes spec-check", () => {
  const result = validateBrief(VALID_BRIEF, {
    labels: ["state:ready", "area:ipc"],
    openBlockers: [],
    verifyCommit: (sha) => sha === "735e71c",
  });
  assert.equal(result.ok, true, result.errors.join("; "));
  assert.deepEqual(result.summary.acceptanceIds, ["AC1", "AC2", "AC3"]);
  assert.deepEqual(result.summary.groundedPaths, [
    "crates/machina-ipc-protocol/src/lib.rs",
    "apps/daemon/src/main.rs",
  ]);
});

test("brief grounding cannot probe parent paths or Windows streams", () => {
  for (const path of ["docs/../../outside", "apps/..\\outside", "scripts/task:stream"]) {
    const checked = [];
    const result = validateBrief(VALID_BRIEF.replace("apps/daemon/src/main.rs", path), {
      verifyCommit: () => true,
      checkPathExists: (candidate) => {
        checked.push(candidate);
        return true;
      },
    });
    assert.equal(result.ok, false);
    assert.deepEqual(checked, ["crates/machina-ipc-protocol/src/lib.rs"]);
  }
});

test("GitHub Issue Form h3 headings validate identically to h2 headings", () => {
  const formBody = VALID_BRIEF.replaceAll("## ", "### ");
  const result = validateBrief(formBody, {
    verifyCommit: () => true,
  });
  assert.equal(result.ok, true, result.errors.join("; "));
});

test("spec-check rejects missing sections, duplicate AC IDs, and missing grounding paths", () => {
  const broken = `
## Outcome
Do something.

## Grounding
- Brief revision: 1
- Base commit: 735e71c
- Starting paths: \`crates/does-not-exist/src/lib.rs\`

## Acceptance
- AC1 — First check
- AC1 — Duplicate check
`;
  const result = validateBrief(broken, { verifyCommit: () => true });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.includes("## Boundaries")));
  assert.ok(result.errors.some((e) => e.includes("## Stop conditions")));
  assert.ok(result.errors.some((e) => e.includes("Duplicate acceptance criterion IDs: AC1")));
  assert.ok(result.errors.some((e) => e.includes("crates/does-not-exist/src/lib.rs")));
});

test("state:ready rejects open native blockers, placeholder SHAs, multiple states, and unresolved decisions", () => {
  const draft = VALID_BRIEF.replace("Base commit: 735e71c", "Base commit: <SHA>").replace(
    "Unresolved decisions: None",
    "Unresolved decisions: Need protocol range decision",
  );
  const result = validateBrief(draft, {
    labels: ["state:ready", "state:waiting"],
    openBlockers: [{ number: 11, title: "Define handshake" }],
  });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.includes("Multiple workflow state labels")));
  assert.ok(result.errors.some((e) => e.includes("blocked by open issues: #11")));
  assert.ok(result.errors.some((e) => e.includes("Base commit SHA")));
  assert.ok(result.errors.some((e) => e.includes("unresolved decisions")));
});

test("selectExecutableIssues filters blocked, assigned, and non-ready issues", () => {
  const issues = [
    {
      number: 14,
      title: "Ready worktrees",
      state: "OPEN",
      labels: [{ name: "state:ready" }],
      assignees: [],
      openBlockers: [],
      milestone: { title: "M1 — Worktrees" },
    },
    {
      number: 12,
      title: "Blocked issue",
      state: "OPEN",
      labels: [{ name: "state:ready" }],
      assignees: [],
      openBlockers: [{ number: 11 }],
      milestone: { title: "M0 — Workspace" },
    },
    {
      number: 13,
      title: "Assigned issue",
      state: "OPEN",
      labels: [{ name: "state:ready" }],
      assignees: [{ login: "worker-1" }],
      openBlockers: [],
      milestone: { title: "M0 — Workspace" },
    },
    {
      number: 11,
      title: "Blocking issue",
      state: "OPEN",
      labels: [{ name: "state:ready" }],
      assignees: [],
      openBlockers: [],
      milestone: { title: "M0 — Workspace" },
    },
  ];
  const ready = selectExecutableIssues(issues);
  assert.deepEqual(
    ready.map((i) => i.number),
    [11, 14],
  );
});

test("checkAcceptanceCoverage detects missing AC evidence in PR body", () => {
  const prMissing = "## Acceptance evidence\n| AC1 | ok |\n| AC3 | ok |";
  const coverage = checkAcceptanceCoverage(VALID_BRIEF, prMissing);
  assert.equal(coverage.ok, false);
  assert.deepEqual(coverage.missing, ["AC2"]);

  const prComplete = `${prMissing}\n| AC2 | ok |`;
  assert.equal(checkAcceptanceCoverage(VALID_BRIEF, prComplete).ok, true);
});

test("tracker-config.json is valid and sync plan computes minimal updates without deleting extras", () => {
  const config = JSON.parse(readFileSync(".github/tracker-config.json", "utf8"));
  assert.ok(config.labels.length >= 20);
  assert.equal(config.milestones.length, 6);
  const plan = computeTrackerSyncPlan(
    config,
    [
      { name: "state:ready", color: "ffffff", description: "old" },
      { name: "custom:keep", color: "000000", description: "" },
    ],
    [
      {
        number: 1,
        title: config.milestones[0].title,
        description: config.milestones[0].description,
      },
    ],
  );
  assert.equal(plan.labelsToUpdate.length, 1);
  assert.equal(plan.labelsToUpdate[0].name, "state:ready");
  assert.equal(plan.labelsToCreate.length, config.labels.length - 1);
  assert.equal(plan.milestonesToCreate.length, config.milestones.length - 1);
  assert.equal(plan.milestonesToUpdate.length, 0);
});

test("tracker sync renames legacy milestones in place and prefers current titles on rerun", () => {
  const config = JSON.parse(readFileSync(".github/tracker-config.json", "utf8"));
  const previous = [
    "M0 — Workspace and feasibility",
    "M1 — Worktrees, ACP runtime and persistence",
    "M2 — Chat UI, sessions and MCP toggles",
    "M3 — Modular workbench, review queue, diff and docs",
    "M4 — Browser preview, element picker and ACL hardening",
    "M5 — Context providers, customization and packaging",
  ].map((title, i) => ({ title, number: 20 - i, description: config.milestones[i].description }));
  const plan = computeTrackerSyncPlan(config, [], [...previous].reverse());
  assert.deepEqual(plan.milestonesToCreate, []);
  assert.deepEqual(
    plan.milestonesToUpdate.map(({ number, title }) => [number, title]),
    config.milestones.map(({ title }, i) => [previous[i].number, title]),
  );

  const duplicate = { ...previous[0], number: 99 };
  const rerun = computeTrackerSyncPlan(config, [], [...plan.milestonesToUpdate, duplicate]);
  assert.deepEqual(rerun.milestonesToCreate, []);
  assert.deepEqual(rerun.milestonesToUpdate, []);
});
