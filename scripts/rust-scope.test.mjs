import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import {
  buildCrateCheckCommands,
  buildRustStageCommands,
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

test("falls back to full workspace for global Rust files, unknown .rs/.toml, or non-Rust triggers", () => {
  const meta = sampleMetadata();
  for (const files of [
    ["Cargo.toml"],
    ["Cargo.lock"],
    [".cargo/defaults.toml"],
    ["rust-toolchain.toml"],
    ["clippy.toml"],
    ["tests/guardrails/fail_unwrap.rs"],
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
