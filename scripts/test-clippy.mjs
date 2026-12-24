import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "smol-toml";

// Put the negative fixture outside the real workspace graph, under its pinned toolchain.
mkdirSync("target", { recursive: true });
const root = mkdtempSync("target/clippy-probe-");
try {
  const {
    workspace: { lints },
  } = parse(readFileSync("Cargo.toml", "utf8"));
  const manifest = join(root, "Cargo.toml");
  writeFileSync(
    manifest,
    stringify({
      workspace: {},
      package: { name: "negative-probe", version: "0.0.0", edition: "2024" },
      lib: { path: "probe.rs" },
      lints,
    }),
  );
  copyFileSync("tests/guardrails/fail_unwrap.rs", join(root, "probe.rs"));
  const result = spawnSync(
    "cargo",
    ["clippy", "--offline", "--manifest-path", manifest, "--message-format=json"],
    { encoding: "utf8" },
  );
  if (result.error) throw result.error;
  const found = result.stdout
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .some(
      (row) => row.message?.code?.code === "clippy::unwrap_used" && row.message.level === "error",
    );
  if (!found || result.status === 0) throw new Error(`Expected a denied unwrap: ${result.stderr}`);
  console.log("Clippy rejected the production unwrap fixture");
} finally {
  rmSync(root, { recursive: true, force: true });
}
