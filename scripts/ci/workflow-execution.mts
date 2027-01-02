// This contract is checked by the infrastructure suite after the frozen install.
const sources =
  "apps/desktop/src apps/desktop/tests apps/desktop/vite.config.ts apps/desktop/vite.fixtures.config.ts apps/desktop/vitest.config.ts apps/desktop/playwright.config.ts scripts tests";

export const FULL_MODE_GUARD =
  "github.event_name != 'pull_request' || needs.ci-scope.outputs.mode != 'docs-skills'";
export const SCOPED_PR_GUARD =
  "github.event_name == 'pull_request' && needs.ci-scope.outputs.mode == 'docs-skills'";

const requiredMandatory: Record<string, string[]> = {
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
  verify: ["node scripts/ci/verify-leg-outcome.mts"],
  dependencies: ["node scripts/ci/verify-leg-outcome.mts"],
  security: [
    "actionlint -color",
    "zizmor --offline .github/workflows",
    "node scripts/ci/secret-scan.mts --run --require-binary",
    "node scripts/ci/verify-semgrep-rules.mts --require-semgrep",
    "node scripts/ci/run-semgrep.mts",
  ],
  "ci-required": ["node scripts/ci/evaluate-required-gate.mts"],
};

export type WorkflowStep = {
  id?: string;
  run?: string;
  if?: unknown;
  "continue-on-error"?: boolean;
  uses?: string;
  with?: Record<string, unknown>;
  env?: Record<string, unknown>;
  shell?: string;
};

export type WorkflowJob = {
  if?: unknown;
  needs?: string | string[];
  outputs?: Record<string, unknown>;
  "continue-on-error"?: boolean;
  defaults?: { run?: { shell?: string } };
  steps?: WorkflowStep[];
};

export type WorkflowDefaults = {
  run?: { shell?: string };
};

function normalizeExpr(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  const wrapped = /^\$\{\{([\s\S]+)\}\}$/.exec(trimmed);
  return (wrapped ? wrapped[1] : trimmed).replace(/\s+/g, " ").trim();
}

function mandatory(item: WorkflowStep | WorkflowJob | undefined): boolean {
  return (
    item !== undefined && item.if === undefined && (item["continue-on-error"] ?? false) === false
  );
}

function fullModeAllowed(step: WorkflowStep | undefined): boolean {
  if (!step || (step["continue-on-error"] ?? false) !== false) return false;
  if (step.if === undefined) return true;
  return normalizeExpr(step.if) === FULL_MODE_GUARD;
}

function scopedPrAllowed(step: WorkflowStep | undefined): boolean {
  if (!step || (step["continue-on-error"] ?? false) !== false) return false;
  return normalizeExpr(step.if) === SCOPED_PR_GUARD;
}

function jobNeeds(job: WorkflowJob | undefined): string[] {
  if (!job?.needs) return [];
  return Array.isArray(job.needs) ? job.needs : [job.needs];
}

function requiredCommands(step: WorkflowStep, checks: string[], security: boolean, shell?: string) {
  if ((step.shell ?? shell) !== undefined || typeof step.run !== "string") return [];
  const lines = step.run
    .trim()
    .split("\n")
    .map((line) => line.trim());
  // Only straight-line blocks can establish that each command executes.
  const setup = (line: string) =>
    security &&
    (line === 'export UV_TOOL_BIN_DIR="$HOME/.local/bin"' ||
      line === 'export PATH="$UV_TOOL_BIN_DIR:$PATH"' ||
      /^uv tool install --force semgrep==[0-9.]+$/.test(line));
  return lines.every((line) => checks.includes(line) || setup(line)) ? lines : [];
}

function checkCiScopeContract(job: WorkflowJob | undefined, missing: string[]) {
  if (!mandatory(job)) {
    missing.push("ci-scope must be an unconditional job");
    return;
  }
  const outputs = job?.outputs ?? {};
  for (const name of ["mode", "reason", "changed_count"]) {
    const output = outputs[name];
    const expression = typeof output === "string" && /^\$\{\{\s*([^{}]+?)\s*\}\}$/.exec(output);
    if (!expression || expression[1] !== `steps.classify.outputs.${name}`) {
      missing.push(`ci-scope must export ${name} directly from the classifier`);
    }
  }
  const steps = job?.steps ?? [];
  const baseCheckout = steps.some(
    (step) =>
      step.uses?.startsWith("actions/checkout@") &&
      normalizeExpr(step.with?.ref) === "github.event.pull_request.base.sha" &&
      step.with?.path === "base",
  );
  if (!baseCheckout) {
    missing.push("ci-scope requires trusted base checkout into base/");
  }
  const classify = steps.find(
    (step) =>
      mandatory(step) &&
      step.id === "classify" &&
      step.env?.CI_BASE_DIR === "base" &&
      typeof step.run === "string" &&
      step.run.includes('node "${CI_BASE_DIR}/scripts/ci/ci-scope.mts"') &&
      !step.run.includes("pr/scripts/ci/ci-scope.mts") &&
      step.run.includes("mode=full"),
  );
  if (!classify) {
    missing.push("ci-scope requires trusted base classifier invocation with mode=full fallback");
  }
}

function checkLegOutcomeWiring(
  name: "verify" | "dependencies",
  steps: WorkflowStep[],
  expectedFullIds: readonly string[],
  expectedScopedId: string,
  missing: string[],
) {
  const legStep = steps.find(
    (step) => mandatory(step) && step.run?.trim() === "node scripts/ci/verify-leg-outcome.mts",
  );
  const env = legStep?.env ?? {};
  if (env.JOB_NAME !== name) {
    missing.push(`${name} leg verification requires env.JOB_NAME=${name}`);
  }
  for (const key of ["GITHUB_EVENT_NAME", "CI_MODE", "SCOPED_STEP_OUTCOME"]) {
    if (typeof env[key] !== "string" || !env[key].trim()) {
      missing.push(`${name} leg verification requires env.${key}`);
    }
  }
  if (normalizeExpr(env.SCOPED_STEP_OUTCOME) !== `steps.${expectedScopedId}.outcome`) {
    missing.push(
      `${name} leg verification SCOPED_STEP_OUTCOME must reference steps.${expectedScopedId}.outcome`,
    );
  }
  const fullPairs =
    typeof env.FULL_STEP_OUTCOMES === "string"
      ? env.FULL_STEP_OUTCOMES.split(",").map((pair) => pair.trim())
      : [];
  const expectedPairs = expectedFullIds.map((id) => `${id}=\${{ steps.${id}.outcome }}`);
  for (const expected of expectedPairs) {
    if (!fullPairs.includes(expected)) {
      missing.push(`${name} leg verification FULL_STEP_OUTCOMES must include ${expected}`);
    }
  }
  if (fullPairs.length !== expectedPairs.length) {
    missing.push(`${name} leg verification FULL_STEP_OUTCOMES must match expected steps exactly`);
  }
}

function checkScopedJob(
  name: "verify" | "dependencies",
  job: WorkflowJob | undefined,
  defaults: WorkflowDefaults | undefined,
  missing: string[],
) {
  if (!mandatory(job)) {
    missing.push(`${name} must not have a job-level if or continue-on-error`);
    return;
  }
  if (!jobNeeds(job).includes("ci-scope")) {
    missing.push(`${name} must depend on ci-scope`);
  }
  const steps = job?.steps ?? [];
  const shell = job?.defaults?.run?.shell ?? defaults?.run?.shell;
  const scopedId = name === "verify" ? "scoped-verify" : "scoped-dependencies";
  const fullIds = name === "verify" ? ["full-verify"] : ["cargo-deny", "pnpm-audit"];

  if (name === "verify") {
    const hasRunVerify = steps.some(
      (step) =>
        step.id === "full-verify" &&
        fullModeAllowed(step) &&
        requiredCommands(step, ["node scripts/ci/run-verify-ci.mts"], false, shell).includes(
          "node scripts/ci/run-verify-ci.mts",
        ),
    );
    if (!hasRunVerify) {
      missing.push("verify requires id=full-verify running run-verify-ci.mts on the full path");
    }
  } else {
    const hasCargoDeny = steps.some(
      (step) =>
        step.id === "cargo-deny" &&
        fullModeAllowed(step) &&
        step.uses?.startsWith("EmbarkStudios/cargo-deny-action@") &&
        step.with?.command === "check",
    );
    if (!hasCargoDeny) {
      missing.push("dependencies requires id=cargo-deny running cargo-deny check on the full path");
    }
    const hasAudit = steps.some(
      (step) =>
        step.id === "pnpm-audit" &&
        fullModeAllowed(step) &&
        requiredCommands(step, ["node scripts/ci/audit-policy.mts --run"], false, shell).includes(
          "node scripts/ci/audit-policy.mts --run",
        ),
    );
    if (!hasAudit) {
      missing.push("dependencies requires id=pnpm-audit running audit-policy.mts on the full path");
    }
  }

  const hasScopedSummary = steps.some(
    (step) =>
      step.id === scopedId &&
      scopedPrAllowed(step) &&
      requiredCommands(step, ["node scripts/ci/ci-scope-summary.mts"], false, shell).includes(
        "node scripts/ci/ci-scope-summary.mts",
      ),
  );
  if (!hasScopedSummary) {
    missing.push(
      `${name} requires id=${scopedId} running ci-scope-summary.mts on the scoped PR path`,
    );
  }
  checkLegOutcomeWiring(name, steps, fullIds, scopedId, missing);
}

function checkGateContract(job: WorkflowJob | undefined, missing: string[]) {
  const gateStep = job?.steps?.find(
    (step) => mandatory(step) && step.run?.trim() === "node scripts/ci/evaluate-required-gate.mts",
  );
  const env = gateStep?.env ?? {};
  for (const key of ["NEEDS_JSON", "CI_MODE", "GITHUB_EVENT_NAME"]) {
    if (typeof env[key] !== "string" || !env[key].trim()) {
      missing.push(`ci-required gate step requires env.${key}`);
    }
  }
}

export function missingChecks(
  jobs: Record<string, WorkflowJob | undefined>,
  defaults?: WorkflowDefaults,
) {
  const missing: string[] = [];
  checkCiScopeContract(jobs["ci-scope"], missing);
  checkScopedJob("verify", jobs.verify, defaults, missing);
  checkScopedJob("dependencies", jobs.dependencies, defaults, missing);
  checkGateContract(jobs["ci-required"], missing);

  for (const [name, checks] of Object.entries(requiredMandatory)) {
    const job = jobs[name];
    const eligible =
      name === "ci-required" ? job?.if === "always()" && !job["continue-on-error"] : mandatory(job);
    const steps = eligible && job ? (job.steps ?? []).filter(mandatory) : [];
    const shell = job?.defaults?.run?.shell ?? defaults?.run?.shell;
    const commands = new Set(
      steps.flatMap((step) => requiredCommands(step, checks, name === "security", shell)),
    );
    for (const check of checks) if (!commands.has(check)) missing.push(`${name} requires ${check}`);
  }
  return missing;
}
