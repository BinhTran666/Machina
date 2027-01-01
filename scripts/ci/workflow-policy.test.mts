import assert from "node:assert/strict";
import test from "node:test";
import {
  isStrictDefaultBranchPushGuard,
  validateWorkflowDirectory,
  validateWorkflowText,
} from "./workflow-policy.mts";

const SAFE_WORKFLOW = `name: CI
on:
  push:
    branches: [main, master]
  pull_request:
  workflow_dispatch:

permissions:
  contents: read

concurrency:
  group: ci-\${{ github.workflow }}-\${{ github.event.pull_request.number || github.ref }}
  cancel-in-progress: \${{ github.event_name == 'pull_request' }}

jobs:
  ci-scope:
    name: CI Scope (Linux)
    runs-on: ubuntu-24.04
    timeout-minutes: 5
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
          path: pr
      - if: github.event_name == 'pull_request' && github.event.pull_request.base.sha != ''
        uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
          ref: \${{ github.event.pull_request.base.sha }}
          path: base
      - run: echo "scope"

  fast-checks:
    name: Fast Checks (Linux)
    runs-on: ubuntu-24.04
    timeout-minutes: 10
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - run: echo "ok"

  verify:
    strategy:
      fail-fast: false
      matrix:
        os: [ubuntu-24.04, windows-2025, macos-26]
    runs-on: \${{ matrix.os }}
    timeout-minutes: 45
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - uses: Swatinem/rust-cache@d1527c8f67ef9af357290475d4af4b0fab8f12e0 # v2.9.3
        with:
          save-if: \${{ github.event_name == 'push' && (github.ref == 'refs/heads/master' || github.ref == 'refs/heads/main') }}
      - run: just verify

  dependencies:
    runs-on: ubuntu-24.04
    timeout-minutes: 15
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - uses: EmbarkStudios/cargo-deny-action@bb119f768ea239e765aeaef5769558d4f21213aa # v2.1.5
        with:
          command: check

  security:
    name: Security Scanning (Linux)
    runs-on: ubuntu-24.04
    timeout-minutes: 15
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
          fetch-depth: 0
      - run: echo "scan"

  ci-required:
    name: CI required
    if: always()
    needs: [ci-scope, fast-checks, verify, dependencies, security]
    runs-on: ubuntu-24.04
    timeout-minutes: 5
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - name: Evaluate required jobs
        env:
          NEEDS_JSON: \${{ toJSON(needs) }}
        run: node scripts/ci/evaluate-required-gate.mts
`;

test("safe PR workflow passes all workflow security and structure policies", () => {
  const findings = validateWorkflowText("ci.yml", SAFE_WORKFLOW);
  assert.deepEqual(findings, []);
});

test("workflow policy checks flow mappings and ignores commented examples", () => {
  const flow = SAFE_WORKFLOW.replace(
    '      - run: echo "ok"',
    "      - { uses: actions/checkout@v7 }",
  );
  assert.ok(validateWorkflowText("ci.yml", flow).some((f) => f.rule === "pin-action-sha"));
  assert.deepEqual(
    validateWorkflowText("ci.yml", `${SAFE_WORKFLOW}\n# \${{ secrets.EXAMPLE }}`),
    [],
  );
});

test("duplicate YAML keys cannot hide workflow steps", () => {
  const duplicate = SAFE_WORKFLOW.replace("    steps:", "    steps: []\n    steps:");
  assert.ok(
    validateWorkflowText("ci.yml", duplicate).some((f) => f.rule === "invalid-workflow-yaml"),
  );
});

test("aliases cannot hide a step from the workflow policy", () => {
  const alias = SAFE_WORKFLOW.replace(
    '      - run: echo "ok"',
    "      - &command { run: echo hello }\n      - *command",
  );
  assert.ok(validateWorkflowText("ci.yml", alias).some((f) => f.rule === "invalid-workflow-yaml"));
});

test("host names outside the verify matrix do not satisfy coverage", () => {
  const mutated = SAFE_WORKFLOW.replace(", macos-26]", "]\n    name: macos-26");
  assert.ok(
    validateWorkflowText("ci.yml", mutated).some((f) => f.rule === "verify-matrix-coverage"),
  );
});

test("rejects unpinned third-party actions including zero-indent steps, multi-space dashes, and reusable jobs", () => {
  const mutated = SAFE_WORKFLOW.replace(
    "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
    "actions/checkout@v7",
  );
  assert.ok(validateWorkflowText("ci.yml", mutated).some((f) => f.rule === "pin-action-sha"));

  const zeroIndentStep = SAFE_WORKFLOW.replace(
    `    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - run: echo "ok"`,
    `    steps:
    - uses: actions/checkout@v7`,
  );
  assert.ok(
    validateWorkflowText("ci.yml", zeroIndentStep).some((f) => f.rule === "pin-action-sha"),
  );

  const multiSpaceDash = SAFE_WORKFLOW.replace(
    '      - run: echo "ok"',
    "      -  uses: evil/unpinned@main",
  );
  assert.ok(
    validateWorkflowText("ci.yml", multiSpaceDash).some((f) => f.rule === "pin-action-sha"),
  );

  const reusableJob = `${SAFE_WORKFLOW}\n  reusable:\n    uses: org/repo/.github/workflows/build.yml@main\n`;
  assert.ok(validateWorkflowText("ci.yml", reusableJob).some((f) => f.rule === "pin-action-sha"));
});

test("rejects excessive write permissions, inline read-all, job read escalation, or missing permissions", () => {
  const writePerm = SAFE_WORKFLOW.replace("contents: read", "contents: write");
  assert.ok(
    validateWorkflowText("ci.yml", writePerm).some((f) => f.rule === "read-only-permissions"),
  );

  const readAll = SAFE_WORKFLOW.replace("permissions:\n  contents: read", "permissions: read-all");
  assert.ok(
    validateWorkflowText("ci.yml", readAll).some((f) => f.rule === "read-only-permissions"),
  );

  const jobWritePerm = SAFE_WORKFLOW.replace(
    "  security:\n",
    "  security:\n    permissions:\n      security-events: write\n",
  );
  assert.ok(
    validateWorkflowText("ci.yml", jobWritePerm).some((f) => f.rule === "read-only-permissions"),
  );

  const jobExtraReadPerm = SAFE_WORKFLOW.replace(
    "  security:\n",
    "  security:\n    permissions:\n      packages: read\n",
  );
  assert.ok(
    validateWorkflowText("ci.yml", jobExtraReadPerm).some(
      (f) => f.rule === "read-only-permissions",
    ),
  );

  const missingPerm = SAFE_WORKFLOW.replace("permissions:\n  contents: read\n\n", "");
  assert.ok(
    validateWorkflowText("ci.yml", missingPerm).some((f) => f.rule === "read-only-permissions"),
  );
});

test("rejects actions/checkout without persist-credentials: false", () => {
  const mutated = SAFE_WORKFLOW.replace(
    "          persist-credentials: false\n",
    "          fetch-depth: 1\n",
  );
  const findings = validateWorkflowText("ci.yml", mutated);
  assert.ok(findings.some((f) => f.rule === "checkout-persist-credentials"));
});

test("rejects privileged pull_request_target and workflow_run triggers even with quoted 'on' keys", () => {
  for (const trigger of ["pull_request_target:", "workflow_run:"]) {
    const mutated = SAFE_WORKFLOW.replace("pull_request:", trigger);
    assert.ok(
      validateWorkflowText("ci.yml", mutated).some((f) => f.rule === "no-privileged-pr-trigger"),
    );
  }
  const quotedOn = SAFE_WORKFLOW.replace("on:\n", '"on":\n').replace(
    "pull_request:",
    "pull_request_target:",
  );
  assert.ok(
    validateWorkflowText("ci.yml", quotedOn).some((f) => f.rule === "no-privileged-pr-trigger"),
  );
});

test("rejects any GitHub expression interpolation inside run blocks including block scalar modifiers", () => {
  for (const replacement of [
    'run: echo "${{ github.event.pull_request.title }}"',
    'run: echo "${{ github.actor }}"',
    'run: |+\n          echo "${{ steps.a.outputs.b }}"',
    "run: |2-\n          echo \"${{ github.event['pull_request'].title }}\"",
  ]) {
    const mutated = SAFE_WORKFLOW.replace('run: echo "ok"', replacement);
    assert.ok(
      validateWorkflowText("ci.yml", mutated).some((f) => f.rule === "no-unsafe-run-interpolation"),
      `Expected no-unsafe-run-interpolation for ${replacement}`,
    );
  }
});

test("rejects secrets references including bracket notation and toJSON(secrets)", () => {
  for (const secretExpr of [
    "${{ secrets.SEMGREP_APP_TOKEN }}",
    "${{ secrets['API_KEY'] }}",
    "${{ toJSON(secrets) }}",
  ]) {
    const mutated = SAFE_WORKFLOW.replace(
      'run: echo "scan"',
      `env:\n          TOKEN: ${secretExpr}\n        run: echo "scan"`,
    );
    assert.ok(
      validateWorkflowText("ci.yml", mutated).some((f) => f.rule === "no-secrets-in-pr-workflow"),
      `Expected secret rejection for ${secretExpr}`,
    );
  }
});

test("rejects missing timeout-minutes on jobs", () => {
  const mutated = SAFE_WORKFLOW.replace("    timeout-minutes: 10\n", "");
  const findings = validateWorkflowText("ci.yml", mutated);
  assert.ok(findings.some((f) => f.rule === "require-job-timeout"));
});

test("rejects cancelling default-branch pushes unconditionally", () => {
  const mutated = SAFE_WORKFLOW.replace(
    "cancel-in-progress: ${{ github.event_name == 'pull_request' }}",
    "cancel-in-progress: true",
  );
  const findings = validateWorkflowText("ci.yml", mutated);
  assert.ok(findings.some((f) => f.rule === "pr-only-cancel"));
});

test("rejects unisolated cache writes and logical-OR bypasses on PR workflows", () => {
  assert.equal(
    isStrictDefaultBranchPushGuard(
      "${{ github.event_name == 'push' && (github.ref == 'refs/heads/master' || github.ref == 'refs/heads/main') }}",
    ),
    true,
  );
  assert.equal(
    isStrictDefaultBranchPushGuard(
      "${{ github.event_name == 'push' || github.ref == 'refs/heads/main' || true }}",
    ),
    false,
  );

  const orBypass = SAFE_WORKFLOW.replace(
    "save-if: ${{ github.event_name == 'push' && (github.ref == 'refs/heads/master' || github.ref == 'refs/heads/main') }}",
    "save-if: ${{ github.event_name == 'push' || github.ref == 'refs/heads/main' }}",
  );
  assert.ok(
    validateWorkflowText("ci.yml", orBypass).some((f) => f.rule === "isolate-pr-cache-writes"),
  );

  const unguardedCache = SAFE_WORKFLOW.replace(
    '      - run: echo "ok"',
    "      - uses: actions/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6.1.0\n        with:\n          path: ~/.cache/test\n          key: test-key",
  );
  assert.ok(
    validateWorkflowText("ci.yml", unguardedCache).some(
      (f) => f.rule === "isolate-pr-cache-writes",
    ),
  );
});

test("rejects cold-cache-verify jobs that enable setup-node or setup-uv caching", () => {
  const nightly = `name: CI Nightly
on:
  schedule:
    - cron: "0 4 * * *"
permissions:
  contents: read
concurrency:
  group: ci-nightly
  cancel-in-progress: false
jobs:
  cold-cache-verify:
    runs-on: ubuntu-24.04
    timeout-minutes: 45
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0
        with:
          node-version: 24
          cache: pnpm
`;
  assert.ok(
    validateWorkflowText("ci-nightly.yml", nightly).some((f) => f.rule === "cold-cache-no-restore"),
  );
});

test("rejects artifact upload with excessive retention or raw trace/secret paths", () => {
  const badUpload = SAFE_WORKFLOW.replace(
    '      - run: echo "ok"',
    "      - uses: actions/upload-artifact@bbbca2ddaa5d8feaa63e36b76fdaad77386f024f # v7.0.0\n        with:\n          name: raw-traces\n          retention-days: 30\n          path: .local/playwright/test-results",
  );
  const findings = validateWorkflowText("ci.yml", badUpload);
  assert.ok(findings.some((f) => f.rule === "minimal-safe-artifacts"));
});

test("rejects CI workflow missing aggregate gate if: always() or required verify matrix hosts", () => {
  const missingAlways = SAFE_WORKFLOW.replace("    if: always()\n", "");
  assert.ok(
    validateWorkflowText("ci.yml", missingAlways).some((f) => f.rule === "ci-required-structure"),
  );

  const missingHost = SAFE_WORKFLOW.replace(
    "os: [ubuntu-24.04, windows-2025, macos-26]",
    "os: [ubuntu-24.04, macos-26]",
  );
  assert.ok(
    validateWorkflowText("ci.yml", missingHost).some((f) => f.rule === "verify-matrix-coverage"),
  );
});

test("rejects path-filter triggers on ci.yml and missing trusted base checkout in ci-scope", () => {
  const withPathsIgnore = SAFE_WORKFLOW.replace(
    "  pull_request:\n",
    "  pull_request:\n    paths-ignore:\n      - '**.md'\n",
  );
  assert.ok(
    validateWorkflowText("ci.yml", withPathsIgnore).some((f) => f.rule === "no-ci-path-filters"),
  );

  const withPushPaths = SAFE_WORKFLOW.replace(
    "    branches: [main, master]\n",
    "    branches: [main, master]\n    paths:\n      - 'crates/**'\n",
  );
  assert.ok(
    validateWorkflowText("ci.yml", withPushPaths).some((f) => f.rule === "no-ci-path-filters"),
  );

  const untrustedRef = SAFE_WORKFLOW.replace(
    "ref: ${{ github.event.pull_request.base.sha }}",
    "ref: ${{ github.event.pull_request.head.sha }}",
  );
  assert.ok(
    validateWorkflowText("ci.yml", untrustedRef).some((f) => f.rule === "ci-scope-trusted-base"),
  );
});

test("repository .github/workflows directory passes all workflow security policies", () => {
  const findings = validateWorkflowDirectory(".github/workflows");
  assert.deepEqual(
    findings,
    [],
    `Expected clean workflows, got:\n${findings.map((f) => `${f.file}:${f.line} [${f.rule}] ${f.message}`).join("\n")}`,
  );
});
