// This contract is checked by the infrastructure suite after the frozen install.
// The standalone workflow-policy command also runs on runners without node_modules.
const sources =
  "apps/desktop/src apps/desktop/tests apps/desktop/vite.config.ts apps/desktop/vite.fixtures.config.ts apps/desktop/vitest.config.ts apps/desktop/playwright.config.ts scripts tests";
const required = {
  "fast-checks": [
    "node scripts/ci/infra-tests.mts",
    "node scripts/ci/workflow-policy.mts",
    "node scripts/skills.mts --check",
    "node scripts/check-workspace-invariants.mts",
    "node scripts/ci/quality-guard.mts",
    "node scripts/bindings.mts --check",
    "cargo fmt --all --check",
    `corepack pnpm exec oxfmt --check ${sources}`,
    `corepack pnpm exec oxlint --deny-warnings -c .oxlintrc.json ${sources}`,
    "corepack pnpm exec oxlint --deny-warnings -c oxlint.design-system.json apps/desktop/src",
    "corepack pnpm exec oxlint --type-aware -c oxlint.promises.json apps/desktop/src apps/desktop/tests",
    "corepack pnpm exec tsc -p apps/desktop --noEmit",
    "corepack pnpm exec tsc -p tsconfig.scripts.json --noEmit",
    "corepack pnpm --filter @machina/desktop run test:types",
    "just test-desktop-unit",
  ],
  verify: ["node scripts/ci/run-verify-ci.mts"],
  security: [
    "actionlint -color",
    "node scripts/ci/workflow-policy.mts",
    "zizmor --offline .github/workflows",
    "node scripts/ci/secret-scan.mts --run --require-binary",
    "node scripts/ci/verify-semgrep-rules.mts --require-semgrep",
    "node scripts/ci/run-semgrep.mts",
  ],
  dependencies: ["node scripts/ci/audit-policy.mts --run"],
  "ci-required": ["node scripts/ci/evaluate-required-gate.mts"],
};

export type WorkflowStep = {
  run?: string;
  if?: unknown;
  "continue-on-error"?: boolean;
  uses?: string;
  with?: Record<string, unknown>;
  shell?: string;
};

export type WorkflowJob = {
  if?: unknown;
  "continue-on-error"?: boolean;
  defaults?: { run?: { shell?: string } };
  steps?: WorkflowStep[];
};

export type WorkflowDefaults = {
  run?: { shell?: string };
};

function mandatory(item: WorkflowStep | undefined): item is WorkflowStep {
  return (
    item !== undefined && item.if === undefined && (item["continue-on-error"] ?? false) === false
  );
}

function requiredCommands(step: WorkflowStep, checks: string[], security: boolean, shell?: string) {
  if ((step.shell ?? shell) !== undefined || typeof step.run !== "string") return [];
  const lines = step.run
    .trim()
    .split("\n")
    .map((line) => line.trim());
  // Only straight-line blocks can establish that each command executes.
  const setup = (line) =>
    security &&
    (line === 'export UV_TOOL_BIN_DIR="$HOME/.local/bin"' ||
      line === 'export PATH="$UV_TOOL_BIN_DIR:$PATH"' ||
      /^uv tool install --force semgrep==[0-9.]+$/.test(line));
  return lines.every((line) => checks.includes(line) || setup(line)) ? lines : [];
}

export function missingChecks(
  jobs: Record<string, WorkflowJob | undefined>,
  defaults?: WorkflowDefaults,
) {
  const missing = [];
  for (const [name, checks] of Object.entries(required)) {
    const job = jobs[name];
    const eligible =
      name === "ci-required" ? job?.if === "always()" && !job["continue-on-error"] : mandatory(job);
    const steps = eligible && job ? (job.steps ?? []).filter(mandatory) : [];
    const shell = job?.defaults?.run?.shell ?? defaults?.run?.shell;
    const commands = new Set(
      steps.flatMap((step) => requiredCommands(step, checks, name === "security", shell)),
    );
    for (const check of checks) if (!commands.has(check)) missing.push(`${name} requires ${check}`);
    if (
      name === "dependencies" &&
      !steps.some(
        (step) =>
          step.uses?.startsWith("EmbarkStudios/cargo-deny-action@") &&
          step.with?.command === "check",
      )
    ) {
      missing.push("dependencies requires cargo-deny check");
    }
  }
  return missing;
}
