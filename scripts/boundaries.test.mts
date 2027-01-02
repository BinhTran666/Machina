import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  checkCapability,
  checkEdge,
  checkFileBudget,
  checkModuleName,
  checkSource,
  checkSources,
  checkStyleTokens,
} from "./boundaries.mts";

test("a domain dependency on Tauri is rejected", () => {
  const { owner, dependency } = JSON.parse(
    readFileSync("tests/guardrails/forbidden-dependency.json", "utf8"),
  );
  assert.throws(() => checkEdge(owner, dependency), /machina-domain.*tauri/);
  assert.doesNotThrow(() => checkEdge("machina-review-engine", "machina-domain"));
});

test("session identity stays independent of wire types and execution adapters", () => {
  for (const owner of ["machina-ipc-protocol", "machina-daemon"]) {
    assert.doesNotThrow(() => checkEdge(owner, "machina-domain"));
    assert.throws(() => checkEdge("machina-domain", owner), /forbidden/);
  }
  for (const owner of ["machina-acp-runtime", "machina-persistence"]) {
    assert.throws(() => checkEdge(owner, "machina-ipc-protocol"), /forbidden/);
    assert.throws(() => checkEdge(owner, "machina-daemon"), /forbidden/);
  }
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
  const shell = {
    identifier: "shell",
    webviews: ["shell"],
    permissions: [
      "allow-shell-info",
      "allow-open-system-link",
      "allow-agent-host-discover",
      "allow-agent-host-submit",
      "allow-agent-host-next",
      "allow-agent-host-cancel-next",
      "allow-agent-host-snapshot",
    ],
  };
  checkCapability({ identifier: "shell", webviews: ["shell"], permissions: ["allow-shell-info"] });
  checkCapability(shell);
  for (const extra of [
    { windows: ["*"] },
    { webviews: ["preview"] },
    { webviews: ["shell", "preview"] },
    { remote: { urls: ["http://localhost:*"] } },
    { local: false },
    { permissions: ["core:default"] },
    { permissions: [...shell.permissions, "opener:default"] },
    { permissions: ["allow-shell-info", "allow-unreviewed"] },
    { permissions: ["allow-shell-info", "allow-shell-info"] },
    { permissions: ["allow-agent-host-submit"] },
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

test("the picker cannot invoke IPC even without an import", () => {
  assert.throws(() => checkSource("picker/client.ts", 'invoke("shell_info")'), /picker cannot/);
  checkSource("picker/client.ts", "export const state = { selector };");
  checkSource("shell.ts", 'invoke("shell_info")');
});

test("production files cannot import dev-only component fixtures", () => {
  assert.throws(
    () =>
      checkSource(
        "app/ShellCheck.tsx",
        'import { variants } from "../design-system/primitives/Button.fixture";',
      ),
    /fixture/,
  );
  assert.throws(
    () => checkSource("features/diff/view.ts", 'import("./Diff.fixture.tsx");'),
    /fixture/,
  );
  checkSource(
    "component-fixtures/fixture-registry.ts",
    'import "../design-system/primitives/Button.fixture";',
  );
  checkSource("design-system/primitives/Button.fixture.tsx", 'import "./Other.fixture";');
  checkSource("design-system/primitives/Button.test.tsx", 'import "./Button.fixture";');
});

test("vague module names are rejected", () => {
  for (const bad of [
    "features/chat/utils.ts",
    "features/chat/util.ts",
    "design-system/tabHelpers.ts",
    "design-system/StringUtils.ts",
    "features/diff/misc/format.ts",
    "features/review/helpers/index.ts",
  ]) {
    assert.throws(() => checkModuleName(bad), /Vague module name/);
  }
  for (const ok of [
    "design-system/cn.ts",
    "features/review/anchor.ts",
    "component-fixtures/define-fixture.ts",
    "bindings/bindings.ts",
  ]) {
    assert.doesNotThrow(() => checkModuleName(ok));
  }
});

test("source file line budgets reject oversized files except generated bindings", () => {
  const tsTooLong = "const x = 1;\n".repeat(301);
  const tsxTooLong = "export const X = () => null;\n".repeat(401);
  assert.throws(() => checkFileBudget("features/chat/state.ts", tsTooLong), /limit 300/);
  assert.throws(() => checkFileBudget("features/chat/View.tsx", tsxTooLong), /limit 400/);
  assert.doesNotThrow(() =>
    checkFileBudget("features/chat/state.test.ts", "const x = 1;\n".repeat(799)),
  );
  assert.doesNotThrow(() => checkFileBudget("bindings/bindings.ts", tsTooLong));
});

test("style token guard rejects arbitrary font sizes, softened foregrounds, and weakened focus rings", () => {
  assert.throws(
    () =>
      checkStyleTokens(
        "features/chat/Row.tsx",
        'export const A = () => <p className="text-[13px]" />;',
      ),
    /Arbitrary font size/,
  );
  assert.throws(
    () =>
      checkStyleTokens(
        "features/chat/Row.tsx",
        'export const A = () => <p className="hover:text-[0.8rem]" />;',
      ),
    /Arbitrary font size/,
  );
  assert.throws(
    () =>
      checkStyleTokens(
        "features/chat/Row.tsx",
        'export const A = () => <p className="text-fg/80" />;',
      ),
    /Softened foreground/,
  );
  assert.throws(
    () =>
      checkStyleTokens(
        "features/chat/Row.tsx",
        'export const A = () => <p className="focus-visible:ring-focus-ring/50" />;',
      ),
    /Weakened focus ring/,
  );
  assert.doesNotThrow(() =>
    checkStyleTokens(
      "app/ShellCheck.tsx",
      'export const A = () => <h1 className="text-[clamp(1.4rem,4vw,2rem)] text-fg-muted focus-visible:ring-focus-ring" />;',
    ),
  );
  assert.doesNotThrow(() =>
    checkStyleTokens("features/chat/Row.test.tsx", 'export const bad = "text-[13px] text-fg/50";'),
  );
});
