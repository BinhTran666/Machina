import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { parse, stringify } from "smol-toml";
import {
  buildCrateCheckCommands,
  buildRustStageCommands,
  collectChangedFiles,
  loadWorkspaceMetadata,
  resolveAffectedRustPackages,
} from "./rust-scope.mjs";

const SAMPLE_ROOT = path.resolve("/repo");

function sampleMetadata() {
  const pkg = (name, relDir, deps = []) => ({
    id: `path+file:///repo/${relDir}#${name}@0.1.0`,
    name,
    manifest_path: path.join(SAMPLE_ROOT, relDir, "Cargo.toml"),
    dependencies: deps.map((dep) => (typeof dep === "string" ? { name: dep, kind: null } : dep)),
  });
  const packages = [
    pkg("machina-domain", "crates/machina-domain"),
    pkg("machina-ipc-protocol", "crates/machina-ipc-protocol", ["machina-domain"]),
    pkg("machina-worktree", "crates/machina-worktree", [{ name: "machina-domain", kind: "dev" }]),
    pkg("machina-daemon", "apps/daemon", ["machina-ipc-protocol"]),
    pkg("machina-desktop-tauri", "apps/desktop/src-tauri", ["machina-ipc-protocol"]),
  ];
  return {
    workspace_root: SAMPLE_ROOT,
    workspace_members: packages.map((p) => p.id),
    packages,
  };
}

test("scopes leaf crate edit to that package alone", () => {
  const result = resolveAffectedRustPackages(["apps/daemon/src/main.rs"], sampleMetadata());
  assert.deepEqual(result, { scope: "packages", packages: ["machina-daemon"] });
});

test("computes transitive reverse dependents including dev-dependencies", () => {
  const meta = sampleMetadata();
  const ipc = resolveAffectedRustPackages(["crates/machina-ipc-protocol/src/lib.rs"], meta);
  assert.deepEqual(ipc, {
    scope: "packages",
    packages: ["machina-daemon", "machina-desktop-tauri", "machina-ipc-protocol"],
  });

  const domain = resolveAffectedRustPackages(["crates/machina-domain/src/lib.rs"], meta);
  assert.deepEqual(domain, {
    scope: "workspace",
    packages: [
      "machina-daemon",
      "machina-desktop-tauri",
      "machina-domain",
      "machina-ipc-protocol",
      "machina-worktree",
    ],
  });
});

test("normalizes Windows path separators when matching package owners", () => {
  const result = resolveAffectedRustPackages(
    ["apps\\desktop\\src-tauri\\src\\main.rs"],
    sampleMetadata(),
  );
  assert.deepEqual(result, { scope: "packages", packages: ["machina-desktop-tauri"] });
});

test("falls back to full workspace for global files, unowned fixtures, or unknown files", () => {
  const meta = sampleMetadata();
  for (const files of [
    ["Cargo.toml"],
    ["Cargo.lock"],
    [".cargo/defaults.toml"],
    ["rust-toolchain.toml"],
    ["clippy.toml"],
    ["tests/guardrails/fail_unwrap.rs"],
    ["apps/daemon/src/main.rs", "tests/compatibility/agent-sessions-v1.json"],
    ["crates/machina-worktree/src/lib.rs", "tests/compatibility/shell-info-v1.json"],
    ["apps/daemon/src/main.rs", "fixtures/shared-data.json"],
    ["unowned/foo.rs"],
    ["apps/daemon/src/main.rs", "scripts/tasks.mjs"],
    ["scripts/tasks.mjs"],
    ["README.md"],
  ]) {
    assert.deepEqual(resolveAffectedRustPackages(files, meta), {
      scope: "workspace",
      packages: [],
    });
  }
});

test("keeps scoped Rust selection when paired with known non-Rust web or docs edits", () => {
  const result = resolveAffectedRustPackages(
    ["apps/daemon/src/main.rs", "apps/desktop/src/main.tsx", "docs/development.md"],
    sampleMetadata(),
  );
  assert.deepEqual(result, { scope: "packages", packages: ["machina-daemon"] });
});

test("collectChangedFiles includes both old and new paths on staged git mv", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "machina-rename-scope-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  mkdirSync(path.join(dir, "crates/machina-worktree"), { recursive: true });
  mkdirSync(path.join(dir, "apps/daemon"), { recursive: true });
  writeFileSync(path.join(dir, "crates/machina-worktree/fixture.json"), '{"v":1}\n');
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });

  execFileSync("git", ["mv", "crates/machina-worktree/fixture.json", "apps/daemon/fixture.json"], {
    cwd: dir,
  });

  const files = collectChangedFiles(dir);
  assert.ok(files.includes("crates/machina-worktree/fixture.json"));
  assert.ok(files.includes("apps/daemon/fixture.json"));

  const scoped = resolveAffectedRustPackages(files, sampleMetadata());
  assert.deepEqual(scoped, {
    scope: "packages",
    packages: ["machina-daemon", "machina-worktree"],
  });
});

test("buildRustStageCommands uses CARGO_BUILD_WARNINGS=deny without legacy -D warnings", () => {
  const scoped = buildRustStageCommands({
    scope: "packages",
    packages: ["machina-daemon", "machina-ipc-protocol"],
  });
  assert.deepEqual(scoped, [
    ["cargo", "fmt", "--all", "--check"],
    {
      argv: [
        "cargo",
        "clippy",
        "--locked",
        "-p",
        "machina-daemon",
        "-p",
        "machina-ipc-protocol",
        "--all-targets",
      ],
      env: { CARGO_BUILD_WARNINGS: "deny" },
    },
    [
      "cargo",
      "test",
      "--locked",
      "-p",
      "machina-daemon",
      "-p",
      "machina-ipc-protocol",
      "--all-targets",
    ],
  ]);

  const full = buildRustStageCommands({ scope: "workspace", packages: [] });
  assert.deepEqual(full[1], {
    argv: ["cargo", "clippy", "--locked", "--workspace", "--all-targets"],
    env: { CARGO_BUILD_WARNINGS: "deny" },
  });
});

test("buildCrateCheckCommands validates crate name and scopes clippy with --no-deps", () => {
  const meta = sampleMetadata();
  assert.deepEqual(buildCrateCheckCommands("machina-daemon", meta), [
    {
      argv: ["cargo", "clippy", "--locked", "--no-deps", "-p", "machina-daemon", "--all-targets"],
      env: { CARGO_BUILD_WARNINGS: "deny" },
    },
    ["cargo", "test", "--locked", "-p", "machina-daemon", "--all-targets"],
  ]);

  assert.throws(
    () => buildCrateCheckCommands("machina-nonexistent", meta),
    /Unknown workspace crate/,
  );
});

test("Cargo.toml debug profile restores full debuginfo for workspace crates and dependencies", (t) => {
  const rootManifest = parse(readFileSync("Cargo.toml", "utf8"));
  const dir = mkdtempSync(path.join(tmpdir(), "machina-profile-probe-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  mkdirSync(path.join(dir, "ext/src"), { recursive: true });
  writeFileSync(
    path.join(dir, "ext/Cargo.toml"),
    stringify({ package: { name: "ext_dep", version: "0.1.0", edition: "2024" } }),
  );
  writeFileSync(path.join(dir, "ext/src/lib.rs"), "pub fn value() -> u32 { 42 }\n");

  mkdirSync(path.join(dir, "ws/app/src"), { recursive: true });
  copyFileSync("rust-toolchain.toml", path.join(dir, "ws/rust-toolchain.toml"));
  writeFileSync(
    path.join(dir, "ws/Cargo.toml"),
    stringify({
      workspace: { resolver: "3", members: ["app"] },
      profile: rootManifest.profile,
    }),
  );
  writeFileSync(
    path.join(dir, "ws/app/Cargo.toml"),
    stringify({
      package: { name: "ws_app", version: "0.1.0", edition: "2024" },
      dependencies: { ext_dep: { path: "../../ext" } },
    }),
  );
  writeFileSync(path.join(dir, "ws/app/src/lib.rs"), "pub fn run() -> u32 { ext_dep::value() }\n");

  const runCheck = (extraArgs) => {
    const result = spawnSync("cargo", ["check", "--offline", "-v", ...extraArgs], {
      cwd: path.join(dir, "ws"),
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stderr.split(/\r?\n/);
  };

  const devLines = runCheck([]);
  const devExt = devLines.find((line) => line.includes("--crate-name ext_dep "));
  const devApp = devLines.find((line) => line.includes("--crate-name ws_app "));
  assert.ok(devExt && devApp, `Expected rustc invocations in dev output:\n${devLines.join("\n")}`);
  assert.match(devApp, /-C debuginfo=(?:1|line-tables-only)\b/);
  assert.doesNotMatch(devExt, /-C debuginfo=(?:1|2|full|limited|line-tables-only)\b/);

  const debugLines = runCheck(["--profile", "debug"]);
  const debugExt = debugLines.find((line) => line.includes("--crate-name ext_dep "));
  const debugApp = debugLines.find((line) => line.includes("--crate-name ws_app "));
  assert.ok(
    debugExt && debugApp,
    `Expected rustc invocations in debug output:\n${debugLines.join("\n")}`,
  );
  assert.match(debugApp, /-C debuginfo=2\b/);
  assert.match(debugExt, /-C debuginfo=2\b/);
});

test("resolves real Machina workspace graph accurately", () => {
  const meta = loadWorkspaceMetadata();
  const daemonOnly = resolveAffectedRustPackages(["apps/daemon/src/main.rs"], meta);
  assert.deepEqual(daemonOnly, { scope: "packages", packages: ["machina-daemon"] });

  const ipc = resolveAffectedRustPackages(["crates/machina-ipc-protocol/src/lib.rs"], meta);
  assert.equal(ipc.scope, "packages");
  assert.ok(ipc.packages.includes("machina-ipc-protocol"));
  assert.ok(ipc.packages.includes("machina-desktop-tauri"));
  assert.ok(!ipc.packages.includes("machina-worktree"));
});
