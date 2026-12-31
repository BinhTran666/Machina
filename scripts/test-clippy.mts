import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify, type TomlTable } from "smol-toml";

// Put guardrail fixtures outside the real workspace graph, under its pinned toolchain.
mkdirSync("target", { recursive: true });
const root = mkdtempSync("target/clippy-probe-");

function runProbe(lints, name, fixturePath) {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  const manifest = join(dir, "Cargo.toml");
  writeFileSync(
    manifest,
    stringify({
      workspace: {},
      package: { name, version: "0.0.0", edition: "2024" },
      lib: { path: "probe.rs" },
      lints,
    }),
  );
  copyFileSync(fixturePath, join(dir, "probe.rs"));
  const result = spawnSync(
    "cargo",
    ["clippy", "--offline", "--manifest-path", manifest, "--message-format=json"],
    { encoding: "utf8" },
  );
  if (result.error) throw result.error;
  const diagnostics = result.stdout
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  return { status: result.status, stderr: result.stderr, diagnostics };
}

function assertRejected(lints, name, fixturePath, expectedCode) {
  const { status, stderr, diagnostics } = runProbe(lints, name, fixturePath);
  const found = diagnostics.some(
    (row) => row.message?.code?.code === expectedCode && row.message.level === "error",
  );
  if (!found || status === 0) {
    throw new Error(`Expected denied ${expectedCode} for ${fixturePath}: ${stderr}`);
  }
}

function assertAccepted(lints, name, fixturePath) {
  const { status, stderr } = runProbe(lints, name, fixturePath);
  if (status !== 0) {
    throw new Error(`Expected ${fixturePath} to pass clippy: ${stderr}`);
  }
}

try {
  const parsed = parse(readFileSync("Cargo.toml", "utf8")) as {
    workspace?: { lints?: TomlTable };
  };
  const lints = parsed.workspace?.lints;
  if (!lints) throw new Error("Cargo.toml is missing workspace.lints");

  assertRejected(lints, "probe-unwrap", "tests/guardrails/fail_unwrap.rs", "clippy::unwrap_used");
  console.log("Clippy rejected the production unwrap fixture");

  assertRejected(
    lints,
    "probe-wildcard-enum",
    "tests/guardrails/fail_wildcard_enum.rs",
    "clippy::wildcard_enum_match_arm",
  );
  assertAccepted(lints, "probe-exhaustive-enum", "tests/guardrails/pass_exhaustive_enum.rs");
  console.log("Clippy verified wildcard_enum_match_arm rejection and exhaustive acceptance");
} finally {
  rmSync(root, { recursive: true, force: true });
}
