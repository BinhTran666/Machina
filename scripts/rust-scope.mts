import { execFileSync } from "node:child_process";
import path from "node:path";

const GLOBAL_RUST_FILES = new Set([
  "Cargo.toml",
  "Cargo.lock",
  "rust-toolchain.toml",
  "clippy.toml",
  ".clippy.toml",
  "deny.toml",
  "justfile",
  "scripts/tasks.mts",
  "scripts/rust-scope.mts",
]);

const KNOWN_NON_RUST_ROOT_FILES = new Set([
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  ".oxfmtrc.json",
  ".oxlintrc.json",
  "oxlint.design-system.json",
]);

function normalizePath(filePath) {
  return filePath.replaceAll("\\", "/").replace(/\/+$/, "");
}

function relativeToWorkspace(manifestPath, workspaceRoot) {
  const manifestDir = path.dirname(manifestPath);
  return normalizePath(path.relative(workspaceRoot, manifestDir));
}

export function collectChangedFiles(cwd = process.cwd()) {
  const git = (...args) =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).split("\0").filter(Boolean);
  return [
    ...git("diff", "--name-only", "--no-renames", "-z", "HEAD"),
    ...git("ls-files", "--others", "--exclude-standard", "-z"),
  ];
}

export function loadWorkspaceMetadata(cwd = process.cwd()) {
  const stdout = execFileSync(
    "cargo",
    ["metadata", "--no-deps", "--locked", "--format-version", "1"],
    { cwd, encoding: "utf8" },
  );
  return JSON.parse(stdout);
}

export function isWorkspaceGlobalRustFile(file) {
  const normalized = normalizePath(file);
  return (
    GLOBAL_RUST_FILES.has(normalized) ||
    normalized.startsWith(".cargo/") ||
    normalized.startsWith("tests/")
  );
}

function isKnownNonRustFile(file) {
  const normalized = normalizePath(file);
  if (normalized.endsWith(".md")) return true;
  if (KNOWN_NON_RUST_ROOT_FILES.has(normalized)) return true;
  if (
    normalized.startsWith("docs/") ||
    normalized.startsWith(".agents/") ||
    normalized.startsWith(".semgrep/")
  ) {
    return true;
  }
  if (normalized.startsWith("apps/desktop/") && !normalized.startsWith("apps/desktop/src-tauri/")) {
    return true;
  }
  return false;
}

type WorkspaceMetadata = {
  workspace_root: string;
  workspace_members?: string[];
  packages?: Array<{
    id: string;
    name: string;
    manifest_path: string;
    dependencies?: Array<{ name: string }>;
  }>;
};

export function resolveAffectedRustPackages(changedFiles: string[], metadata: WorkspaceMetadata) {
  const workspaceRoot = metadata.workspace_root;
  const memberIds = new Set(metadata.workspace_members ?? []);
  const members = (metadata.packages ?? [])
    .filter((pkg) => memberIds.size === 0 || memberIds.has(pkg.id))
    .map((pkg) => ({
      name: pkg.name,
      dir: relativeToWorkspace(pkg.manifest_path, workspaceRoot),
      dependencies: pkg.dependencies ?? [],
    }));

  const memberNames = new Set(members.map((m) => m.name));
  const membersByPrefix = [...members].sort((a, b) => b.dir.length - a.dir.length);

  const reverseDeps = new Map<string, Set<string>>(members.map((m) => [m.name, new Set<string>()]));
  for (const member of members) {
    for (const dep of member.dependencies) {
      if (memberNames.has(dep.name)) reverseDeps.get(dep.name)?.add(member.name);
    }
  }

  const direct = new Set<string>();
  for (const rawFile of changedFiles) {
    const file = normalizePath(rawFile);
    if (!file) continue;
    if (isWorkspaceGlobalRustFile(file)) {
      return { scope: "workspace", packages: [] };
    }
    const owner = membersByPrefix.find(
      (m) => m.dir.length > 0 && (file === m.dir || file.startsWith(`${m.dir}/`)),
    );
    if (owner) {
      if (!file.endsWith(".md")) direct.add(owner.name);
      continue;
    }
    if (isKnownNonRustFile(file)) continue;
    return { scope: "workspace", packages: [] };
  }

  if (direct.size === 0) {
    return { scope: "workspace", packages: [] };
  }

  const affected = new Set(direct);
  const queue = [...direct];
  while (queue.length > 0) {
    const current = queue.shift();
    if (!current) continue;
    for (const dependent of reverseDeps.get(current) ?? []) {
      if (!affected.has(dependent)) {
        affected.add(dependent);
        queue.push(dependent);
      }
    }
  }

  const packages = [...affected].sort();
  if (packages.length >= members.length) {
    return { scope: "workspace", packages };
  }
  return { scope: "packages", packages };
}

export function buildRustStageCommands(scopeResult) {
  const targetFlags =
    scopeResult.scope === "packages" && scopeResult.packages.length > 0
      ? scopeResult.packages.flatMap((pkg) => ["-p", pkg])
      : ["--workspace"];
  return [
    ["cargo", "fmt", "--all", "--check"],
    {
      argv: ["cargo", "clippy", "--locked", ...targetFlags, "--all-targets"],
      env: { CARGO_BUILD_WARNINGS: "deny" },
    },
    ["cargo", "test", "--locked", ...targetFlags, "--all-targets"],
  ];
}

export function buildCrateCheckCommands(pkg, metadata) {
  const memberIds = new Set(metadata.workspace_members ?? []);
  const memberNames = new Set(
    (metadata.packages ?? [])
      .filter((entry) => memberIds.size === 0 || memberIds.has(entry.id))
      .map((entry) => entry.name),
  );
  if (!pkg || !memberNames.has(pkg)) {
    const known = [...memberNames].sort().join(", ");
    throw new Error(`Unknown workspace crate "${pkg ?? ""}". Expected one of: ${known}`);
  }
  return [
    {
      argv: ["cargo", "clippy", "--locked", "--no-deps", "-p", pkg, "--all-targets"],
      env: { CARGO_BUILD_WARNINGS: "deny" },
    },
    ["cargo", "test", "--locked", "-p", pkg, "--all-targets"],
  ];
}
