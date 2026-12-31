// This contract is checked by the infrastructure suite after the frozen install.
// The standalone workflow-policy command also runs on runners without node_modules.
const sources =
  "apps/desktop/src apps/desktop/tests apps/desktop/vite.config.ts apps/desktop/vite.fixtures.config.ts apps/desktop/vitest.config.ts apps/desktop/playwright.config.ts scripts tests";
const required = {
  "fast-checks": [
    "node scripts/ci/infra-tests.mjs",
    "node scripts/ci/workflow-policy.mjs",
    "node scripts/skills.mjs --check",
    "node scripts/check-workspace-invariants.mjs",
    "node scripts/ci/quality-guard.mjs",
    "node scripts/bindings.mjs --check",
    "cargo fmt --all --check",
    `corepack pnpm exec oxfmt --check ${sources}`,
    `corepack pnpm exec oxlint --deny-warnings -c .oxlintrc.json ${sources}`,
    "corepack pnpm exec oxlint --deny-warnings -c oxlint.design-system.json apps/desktop/src",
    "corepack pnpm exec oxlint --type-aware -c oxlint.promises.json apps/desktop/src apps/desktop/tests",
    "corepack pnpm exec tsc -p apps/desktop --noEmit",
    "corepack pnpm --filter @machina/desktop run test:types",
    "just test-desktop-unit",
  ],
  verify: ["node scripts/ci/run-verify-ci.mjs"],
  security: [
    "actionlint -color",
    "node scripts/ci/workflow-policy.mjs",
    "zizmor --offline .github/workflows",
    "node scripts/ci/secret-scan.mjs --run --require-binary",
    "node scripts/ci/verify-semgrep-rules.mjs --require-semgrep",
    "node scripts/ci/run-semgrep.mjs",
  ],
  dependencies: ["node scripts/ci/audit-policy.mjs --run"],
  "ci-required": ["node scripts/ci/evaluate-required-gate.mjs"],
};

function mandatory(item) {
  return item && item.if === undefined && (item["continue-on-error"] ?? false) === false;
}

function requiredCommands(step, checks, security, shell) {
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

export function missingChecks(jobs, defaults) {
  const missing = [];
  for (const [name, checks] of Object.entries(required)) {
    const job = jobs[name];
    const steps = (
      name === "ci-required" ? job?.if === "always()" && !job["continue-on-error"] : mandatory(job)
    )
      ? (job.steps ?? []).filter(mandatory)
      : [];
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
