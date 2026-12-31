import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

test("the installed type-aware lint rejects a floating promise and accepts an awaited call", (t) => {
  mkdirSync(".local", { recursive: true });
  const cwd = mkdtempSync(path.resolve(".local", "machina-promises-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(
    path.join(cwd, "tsconfig.json"),
    '{"compilerOptions":{"target":"ES2022","strict":true}}',
  );
  writeFileSync(path.join(cwd, "floating.ts"), "async function load(){} load();");
  writeFileSync(
    path.join(cwd, "handled.ts"),
    "async function save(){} async function run(){await save();}",
  );
  const result = spawnSync(
    process.execPath,
    [
      path.resolve("node_modules/oxlint/bin/oxlint"),
      "--type-aware",
      "-c",
      path.resolve("oxlint.promises.json"),
      "--format",
      "json",
      "--no-ignore",
      "floating.ts",
      "handled.ts",
    ],
    { cwd, encoding: "utf8" },
  );
  assert.equal(result.status, 1, result.stderr || result.stdout);
  assert.match(result.stdout, /^\s*\{/, result.stdout);
  const { diagnostics } = JSON.parse(result.stdout);
  assert.equal(diagnostics.length, 1, result.stdout);
  assert.match(diagnostics[0].code, /no-floating-promises/);
  assert.equal(path.basename(diagnostics[0].filename), "floating.ts");
});
