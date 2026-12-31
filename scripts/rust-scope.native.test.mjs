import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { parse, stringify } from "smol-toml";
import { loadWorkspaceMetadata, resolveAffectedRustPackages } from "./rust-scope.mjs";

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
