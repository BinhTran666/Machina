import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checkCapability, checkEdge, checkSource, checkSources } from "./boundaries.mjs";

test("a domain dependency on Tauri is rejected", () => {
  const { owner, dependency } = JSON.parse(
    readFileSync("tests/guardrails/forbidden-dependency.json", "utf8"),
  );
  assert.throws(() => checkEdge(owner, dependency), /machina-domain.*tauri/);
  assert.doesNotThrow(() => checkEdge("machina-review-engine", "machina-domain"));
});

test("daemon and relay cannot acquire desktop credential adapters", () => {
  for (const name of ["machina-daemon", "machina-wsl-relay"]) {
    assert.throws(() => checkEdge(name, "machina-provider-linear"), /forbidden/);
  }
});

test("feature imports cannot bypass sibling APIs", () => {
  const path = "features/chat/sub/view.ts";
  checkSource(path, 'import { send } from "../../review";');
  assert.throws(() => checkSource(path, 'export * from "../../review/private";'), /private/);
  assert.throws(() => checkSource(path, 'import("../../review/store");'), /store/);
});

test("picker stays separate from Tauri and trusted desktop modules", () => {
  for (const source of [
    'import { invoke } from "@tauri-apps/api/core";',
    'import("../app");',
    "import(path);",
    'import "picker/other-package";',
    'import "./../../src/app";',
  ]) {
    assert.throws(() => checkSource("picker/client.ts", source), /picker/);
  }
  checkSource("picker/client.ts", 'import "./helper";');
});

test("window-wide and remote capabilities must fail", () => {
  const shell = { identifier: "shell", webviews: ["shell"], permissions: ["allow-shell-info"] };
  checkCapability(shell);
  for (const extra of [
    { windows: ["*"] },
    { webviews: ["preview"] },
    { remote: { urls: ["http://localhost:*"] } },
    { permissions: ["core:default"] },
  ]) {
    assert.throws(() => checkCapability({ ...shell, ...extra }), /capability/);
  }
});

test("dynamic imports cannot hide private modules", () => {
  const file = "features/chat/view.ts";
  for (const expr of [
    "import(`../review/store`)",
    'import("../review\\x2fstore")',
    "import(name)",
  ]) {
    assert.throws(() => checkSource(file, expr), /private|computed/);
  }
  checkSource(file, "import(`../review`)");
});

test("scan the actual module behind a local picker import", (t) => {
  const root = mkdtempSync(join(tmpdir(), "machina-imports-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "picker"));
  for (const ext of ["mjs", "mts", "cjs", "cts"]) {
    const bridge = join(root, "picker", `bridge.${ext}`);
    writeFileSync(join(root, "picker/client.ts"), `import "./bridge.${ext}";`);
    writeFileSync(bridge, 'import("../app");');
    assert.throws(() => checkSources(root), /picker cannot/);
    writeFileSync(bridge, 'require("../app");');
    assert.throws(() => checkSources(root), /picker cannot/);
    writeFileSync(bridge, "const ok = true;");
    checkSources(root);
  }
});
