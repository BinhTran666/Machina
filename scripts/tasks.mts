import { spawnSync } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync } from "node:fs";
import process from "node:process";
import { nodeSuites } from "./ci/infra-tests.mts";
import { checkStages, planDiff } from "./check-diff.mts";
import { computeWorkspaceHash, isStageCached, readCache, recordStagePass } from "./check-cache.mts";
import { nodeArgs } from "./node-runtime.mts";
import {
  buildCrateCheckCommands,
  buildRustStageCommands,
  collectChangedFiles,
  loadWorkspaceMetadata,
  resolveAffectedRustPackages,
} from "./rust-scope.mts";

const task = process.argv[2];
const summary = process.argv.includes("--summary");
const useCache = task === "check-diff" && !process.argv.includes("--no-cache");
const log = `.local/${task}-${process.pid}.log`;
const windows = process.platform === "win32";
const nodeCommand = (...args: string[]) => [process.execPath, ...nodeArgs(...args)];
const commands = {
  tools: [
    "node --version",
    "rustc --version",
    "cargo --version",
    "corepack pnpm --version",
    "just --version",
  ],
  guard: [nodeCommand("scripts/ci/quality-guard.mts")],
  navigation: [nodeCommand("--test", "scripts/navigation.test.mts")],
  skills: [
    nodeCommand("scripts/skills.mts", "--check"),
    nodeCommand("--test", "scripts/skills.test.mts"),
  ],
  scripts: [
    nodeCommand("scripts/ci/workflow-policy.mts"),
    "corepack pnpm exec oxfmt --check scripts",
    "corepack pnpm exec oxlint --deny-warnings -c .oxlintrc.json scripts",
    "corepack pnpm exec tsc -p tsconfig.scripts.json --noEmit",
  ],
  bindings: [nodeCommand("scripts/bindings.mts", "--check")],
  policy: [
    nodeCommand("scripts/skills.mts", "--check"),
    nodeCommand("scripts/ci/infra-tests.mts"),
    nodeCommand("scripts/ci/workflow-policy.mts"),
    nodeCommand("scripts/ci/quality-guard.mts"),
    nodeCommand("scripts/check-workspace-invariants.mts"),
    nodeCommand("scripts/bindings.mts", "--check"),
    "corepack pnpm exec tsc -p tsconfig.scripts.json --noEmit",
  ],
  rust: buildRustStageCommands({ scope: "workspace", packages: [] }),
  web: [
    "corepack pnpm exec oxfmt --check apps/desktop/src apps/desktop/tests apps/desktop/vite.config.ts apps/desktop/vite.fixtures.config.ts apps/desktop/vitest.config.ts apps/desktop/playwright.config.ts scripts tests",
    "corepack pnpm exec oxlint --deny-warnings -c .oxlintrc.json apps/desktop/src apps/desktop/tests apps/desktop/vite.config.ts apps/desktop/vite.fixtures.config.ts apps/desktop/vitest.config.ts apps/desktop/playwright.config.ts scripts tests",
    "corepack pnpm exec oxlint --deny-warnings -c oxlint.design-system.json apps/desktop/src",
    "corepack pnpm exec oxlint --type-aware -c oxlint.promises.json apps/desktop/src apps/desktop/tests",
    "corepack pnpm exec tsc -p apps/desktop --noEmit",
    "corepack pnpm --filter @machina/desktop run test:types",
  ],
  "desktop-tests": [
    "corepack pnpm --filter @machina/desktop run test:unit",
    "corepack pnpm --filter @machina/desktop run test:e2e",
  ],
  builds: [
    nodeCommand("scripts/test-clippy.mts"),
    "corepack pnpm --filter @machina/desktop tauri build --debug --no-bundle",
    "cargo build --locked -p machina-daemon -p machina-wsl-relay",
  ],
};
function stageCommands(stage: string, plan: { stages: string[]; rustFiles?: string[] }) {
  const scoped = task === "check-diff" && !plan.stages.includes("policy");
  if (stage === "scripts") {
    const suites = nodeSuites(diffFiles).filter((file) => {
      if (file === "scripts/navigation.test.mts") return !plan.stages.includes("navigation");
      if (file === "scripts/skills.test.mts") return !plan.stages.includes("skills");
      return true;
    });
    return suites.length
      ? [nodeCommand("--test", ...suites), ...commands.scripts]
      : commands.scripts;
  }
  if (scoped && stage === "web" && !plan.stages.includes("rust")) {
    return [
      nodeCommand("scripts/check-workspace-invariants.mts", "--desktop-only"),
      ...commands.web,
    ];
  }
  if (scoped && stage === "rust") {
    const scope = resolveAffectedRustPackages(plan.rustFiles ?? [], loadWorkspaceMetadata());
    const checks = [nodeCommand("scripts/check-workspace-invariants.mts")];
    // A dependency of the protocol can change generated types too.
    if (
      !plan.stages.includes("bindings") &&
      (scope.scope === "workspace" || scope.packages.includes("machina-ipc-protocol"))
    ) {
      checks.push(...commands.bindings);
    }
    return [...checks, ...buildRustStageCommands(scope)];
  }
  if (stage === "crate") {
    const pkg = process.argv.slice(3).find((arg) => !arg.startsWith("-"));
    return buildCrateCheckCommands(pkg, loadWorkspaceMetadata());
  }
  return commands[stage as keyof typeof commands];
}
function stages() {
  switch (task) {
    case "doctor":
      return ["tools"];
    case "check-crate":
      return ["crate"];
    case "check":
      return checkStages;
    case "verify":
      return [...checkStages, "builds"];
    default:
      throw new Error("Expected doctor, check-crate, check-diff, check or verify");
  }
}

const diffFiles = task === "check-diff" ? collectChangedFiles() : [];
const plan = task === "check-diff" ? planDiff(diffFiles) : { stages: stages() };
if (!plan.stages.length) console.log("No changes against HEAD. No checks ran.");
const cache = useCache ? readCache() : {};
if (summary) mkdirSync(".local", { recursive: true });
const fd = summary ? openSync(log, "w") : undefined;
for (const stage of plan.stages) {
  const digest = useCache && checkStages.includes(stage) ? computeWorkspaceHash(stage) : undefined;
  if (useCache && digest && isStageCached(cache, stage, digest)) {
    if (summary) console.log(`${stage} passed (cached)`);
    else console.log(`> ${stage}: unchanged since last passing check-diff (cached)`);
    continue;
  }
  for (const entry of stageCommands(stage, plan)) {
    const argv = Array.isArray(entry)
      ? entry
      : typeof entry === "string"
        ? entry.split(" ")
        : entry.argv;
    const extraEnv = typeof entry === "object" && !Array.isArray(entry) ? entry.env : undefined;
    const [exe, ...args] = argv;
    const command = argv.join(" ");
    if (!summary) console.log(`> ${command}`);
    // Only fixed commands above are passed through cmd.exe for Corepack's .cmd shim.
    const result = spawnSync(exe, args, {
      env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
      shell: windows && exe === "corepack",
      stdio: summary ? ["ignore", fd, fd] : "inherit",
    });
    if (result.status !== 0) {
      console.error(`Failed: ${command}`, result.error?.message ?? "");
      process.exitCode = result.status ?? 1;
      break;
    }
  }
  if (process.exitCode) break;
  if (useCache && digest) {
    const afterDigest = computeWorkspaceHash(stage);
    const saved = recordStagePass(cache, stage, digest, afterDigest);
    if (!saved) {
      const note = `${stage} passed (workspace changed during run; not cached)`;
      console.log(summary ? note : `> ${note}`);
      continue;
    }
  }
  if (summary) console.log(`${stage} passed`);
}
if (summary) {
  if (fd !== undefined) closeSync(fd);
  if (process.exitCode) {
    console.error(
      readFileSync(log, "utf8")
        .trimEnd()
        .split(/\r?\n/)
        .slice(-18)
        .map((line) => line.slice(0, 220))
        .join("\n"),
    );
  }
  console.log(`Full log: ${log}`);
}
