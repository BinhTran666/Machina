import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildCrateCheckCommands,
  buildRustStageCommands,
  collectChangedFiles,
  resolveAffectedRustPackages,
} from "./rust-scope.mts";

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
    ["apps/daemon/src/main.rs", "scripts/tasks.mts"],
    ["scripts/tasks.mts"],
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
