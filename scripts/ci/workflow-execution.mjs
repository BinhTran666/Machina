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

export function missingChecks(jobs) {
  const missing = [];
  for (const [name, checks] of Object.entries(required)) {
    const job = jobs[name];
    const steps = (
      name === "ci-required" ? job?.if === "always()" && !job["continue-on-error"] : mandatory(job)
    )
      ? (job.steps ?? []).filter(mandatory)
      : [];
    const commands = new Set();
    for (const step of steps) {
      if (step.shell || typeof step.run !== "string") continue;
      const lines = step.run
        .trim()
        .split("\n")
        .map((line) => line.trim());
      // Accept only straight-line command blocks. Never count comments, strings or control flow.
      if (
        lines.every(
          (line) =>
            checks.includes(line) ||
            (name === "security" &&
              (line === 'export UV_TOOL_BIN_DIR="$HOME/.local/bin"' ||
                line === 'export PATH="$UV_TOOL_BIN_DIR:$PATH"' ||
                /^uv tool install --force semgrep==[0-9.]+$/.test(line))),
        )
      ) {
        for (const line of lines) commands.add(line);
      }
    }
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
