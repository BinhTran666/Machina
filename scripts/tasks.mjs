import { execFileSync, spawnSync } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync } from "node:fs";
import process from "node:process";
import { computeWorkspaceHash, isStageCached, readCache, recordStagePass } from "./check-cache.mjs";

const task = process.argv[2];
const summary = process.argv.includes("--summary");
const useCache = task === "check-diff" && !process.argv.includes("--no-cache");
const log = `.local/${task}-${process.pid}.log`;
const windows = process.platform === "win32";
const commands = {
  tools: [
    "node --version",
    "rustc --version",
    "cargo --version",
    "corepack pnpm --version",
    "just --version",
  ],
  policy: [
    "node scripts/skills.mjs --check",
    "node --test scripts/boundaries.test.mjs scripts/check-cache.test.mjs scripts/github-trust.test.mjs scripts/navigation.test.mjs scripts/spec-check.test.mjs scripts/untrusted-github.test.mjs scripts/fixtures/fixtures.test.mjs scripts/ci/audit-policy.test.mjs scripts/ci/evaluate-required-gate.test.mjs scripts/ci/install-pinned-tool.test.mjs scripts/ci/quality-guard.test.mjs scripts/ci/resolve-ci-paths.test.mjs scripts/ci/run-verify-ci.test.mjs scripts/ci/secret-scan.test.mjs scripts/ci/verify-semgrep-rules.test.mjs scripts/ci/workflow-policy.test.mjs",
    "node scripts/ci/workflow-policy.mjs",
    "node scripts/ci/quality-guard.mjs",
    "node scripts/check-workspace-invariants.mjs",
    "node scripts/bindings.mjs --check",
  ],
  rust: [
    "cargo fmt --all --check",
    "cargo clippy --locked --workspace --all-targets -- -D warnings",
    "cargo test --locked --workspace --all-targets",
  ],
  web: [
    "corepack pnpm exec oxfmt --check apps/desktop/src apps/desktop/tests apps/desktop/vite.config.ts apps/desktop/vite.fixtures.config.ts apps/desktop/vitest.config.ts apps/desktop/playwright.config.ts scripts tests",
    "corepack pnpm exec oxlint --deny-warnings -c .oxlintrc.json apps/desktop/src apps/desktop/tests apps/desktop/vite.config.ts apps/desktop/vite.fixtures.config.ts apps/desktop/vitest.config.ts apps/desktop/playwright.config.ts scripts tests",
    "corepack pnpm exec oxlint --deny-warnings -c oxlint.design-system.json apps/desktop/src",
    "corepack pnpm exec tsc -p apps/desktop --noEmit",
    "corepack pnpm --filter @machina/desktop run test:types",
  ],
  "desktop-tests": [
    "corepack pnpm --filter @machina/desktop run test:unit",
    "corepack pnpm --filter @machina/desktop run test:e2e",
  ],
  builds: [
    "node scripts/test-clippy.mjs",
    "corepack pnpm --filter @machina/desktop tauri build --debug --no-bundle",
    "cargo build --locked -p machina-daemon -p machina-wsl-relay",
  ],
};
function changedTasks() {
  const git = (...args) =>
    execFileSync("git", args, { encoding: "utf8" }).split("\0").filter(Boolean);
  const files = [
    ...git("diff", "--name-only", "-z", "HEAD"),
    ...git("ls-files", "--others", "--exclude-standard", "-z"),
  ];
  const orderedStages = ["policy", "rust", "web", "desktop-tests"];
  const groups = new Set(["policy"]);
  for (const path of files) {
    if (
      path.startsWith("apps/desktop/src-tauri/") ||
      path.startsWith("crates/") ||
      /\.(rs|toml)$/.test(path)
    ) {
      groups.add("rust");
    } else if (path.startsWith("apps/desktop/") && !path.endsWith(".md")) {
      groups.add("web");
      groups.add("desktop-tests");
    } else if (!path.endsWith(".md")) {
      return orderedStages;
    }
  }
  return orderedStages.filter((stage) => groups.has(stage));
}
function stages() {
  switch (task) {
    case "doctor":
      return ["tools"];
    case "check-diff":
      return changedTasks();
    case "check":
      return ["policy", "rust", "web", "desktop-tests"];
    case "verify":
      return ["policy", "rust", "web", "desktop-tests", "builds"];
    default:
      throw new Error("Expected doctor, check-diff, check or verify");
  }
}

const plan = stages();
const cache = useCache ? readCache() : {};
if (summary) mkdirSync(".local", { recursive: true });
const fd = summary ? openSync(log, "w") : undefined;
for (const stage of plan) {
  const digest = useCache ? computeWorkspaceHash(stage) : undefined;
  if (useCache && digest && isStageCached(cache, stage, digest)) {
    if (summary) console.log(`${stage} passed (cached)`);
    else console.log(`> ${stage}: unchanged since last passing check-diff (cached)`);
    continue;
  }
  for (const command of commands[stage]) {
    if (!summary) console.log(`> ${command}`);
    const [exe, ...args] = command.split(" ");
    // Only fixed commands above are passed through cmd.exe for Corepack's .cmd shim.
    const result = spawnSync(exe, args, {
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
  closeSync(fd);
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
