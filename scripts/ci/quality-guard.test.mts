import assert from "node:assert/strict";
import test from "node:test";
import {
  checkPlaywrightVersionParity,
  checkTauriCsp,
  checkTrackedFilesHygiene,
  inspectJsTsSource,
  inspectRustSource,
  runRepositoryQualityGuard,
} from "./quality-guard.mts";

test("rejects tracked .env and .local files while allowing .env.example", () => {
  const findings = checkTrackedFilesHygiene([
    ".env",
    "apps/desktop/.env.local",
    ".env.example",
    ".local/verify-123.log",
    "README.md",
  ]);
  assert.equal(findings.length, 3);
  assert.ok(findings.every((f) => f.rule === "no-tracked-env-or-local"));
});

test("rejects unexplained lint/security suppressions including triple-slash and mid-comment nosemgrep", () => {
  const bad = [
    "// @ts-ignore",
    "/// @ts-ignore",
    "/*** @ts-nocheck */",
    "// oxlint-disable-next-line no-explicit-any",
    "const x = 1; // bypass nosemgrep",
  ].join("\n");
  const badFindings = inspectJsTsSource("apps/desktop/src/example.ts", bad);
  assert.equal(badFindings.length, 5);

  const good = [
    "// oxlint-disable-next-line no-control-regex -- intentionally stripping ANSI escape sequences",
    "// @ts-expect-error -- verified protocol compatibility boundary",
    'export const literalMention = "// nosemgrep";',
    "export const ok = true;",
  ].join("\n");
  assert.deepEqual(inspectJsTsSource("apps/desktop/src/example.ts", good), []);
});

test("rejects focused/skipped/fixme/options-skipped tests while allowing conditional runtime skips", () => {
  const badTest = `
import { describe, it, test } from "vitest";
describe.only("x", () => {});
it.skip("y", () => {});
test.fixme("broken", () => {});
test.skip(\`tmpl\`, () => {});
test.concurrent.only("c", () => {});
test("opt-skip", { skip: true }, () => {});
`;
  const findings = inspectJsTsSource("apps/desktop/tests/unit/sample.test.ts", badTest);
  assert.equal(findings.length, 6);
  assert.ok(findings.every((f) => f.rule === "no-hidden-test-skip"));

  const conditionalSkip = `
import test from "node:test";
test("conditional", (t) => {
  if (process.platform === "win32") t.skip("POSIX only");
});
`;
  assert.deepEqual(inspectJsTsSource("scripts/sample.test.mts", conditionalSkip), []);
});

test("rejects DOM XSS, eval/Function, client secrets (including destructuring and VITE_), and unsafe child_process shells without RegExp.exec false positives", () => {
  assert.ok(
    inspectJsTsSource(
      "apps\\desktop\\src\\Bad.tsx",
      'export const Bad = () => <div dangerouslySetInnerHTML={{ __html: "x" }} />;',
    ).some((f) => f.rule === "no-dangerous-dom-or-eval"),
  );
  assert.ok(
    inspectJsTsSource("apps/desktop/src/dyn.ts", 'export const f = Function("return 1");').some(
      (f) => f.rule === "no-dangerous-dom-or-eval",
    ),
  );
  assert.ok(
    inspectJsTsSource("apps/desktop/src/dyn.ts", 'globalThis.eval("1");').some(
      (f) => f.rule === "no-dangerous-dom-or-eval",
    ),
  );
  assert.ok(
    inspectJsTsSource("apps/desktop/src/leak.ts", "const { GITHUB_TOKEN } = process.env;").some(
      (f) => f.rule === "no-client-provider-secrets",
    ),
  );
  assert.ok(
    inspectJsTsSource(
      "apps/desktop/src/leak.ts",
      "const k = import.meta.env.VITE_GITHUB_TOKEN;",
    ).some((f) => f.rule === "no-client-provider-secrets"),
  );

  // RegExp.prototype.exec with interpolated template literal must NOT false-positive
  assert.deepEqual(
    inspectJsTsSource("scripts/parser.mts", "const r = /a/; export const m = r.exec(`x ${1}`);"),
    [],
  );

  // child_process dynamic execSync, concatenation, string shell, and variable shell must FAIL
  for (const snippet of [
    'import { execSync } from "node:child_process"; execSync(`echo ${x}`);',
    'import { execSync } from "node:child_process"; execSync("echo " + x);',
    'import { spawnSync } from "node:child_process"; spawnSync("sh", [], { shell: "/bin/sh" });',
    'import { execFileSync } from "node:child_process"; execFileSync("x", [], { shell: true });',
    'import { spawnSync } from "node:child_process"; const s = true; spawnSync("x", [], { shell: s });',
  ]) {
    assert.ok(
      inspectJsTsSource("scripts/bad-runner.mts", snippet).some(
        (f) => f.rule === "no-unsafe-script-shell",
      ),
      `Expected no-unsafe-script-shell for: ${snippet}`,
    );
  }
});

test("desktop source rejects unsafe HTML props, DOM writes and credential reads", () => {
  const inspect = (source: string) => inspectJsTsSource("apps/desktop/src/view.tsx", source);
  for (const source of [
    'createElement("div", { dangerouslySetInnerHTML: html });',
    'const props = { "dangerouslySetInnerHTML": html };',
    "el.innerHTML = content;",
    "el.innerHTML += content;",
    "el.outerHTML = content;",
    "document.writeln(content);",
    'el.insertAdjacentHTML("beforeend", content);',
  ]) {
    assert.deepEqual(
      inspect(source).map((f) => f.rule),
      ["no-dangerous-dom-or-eval"],
      source,
    );
  }
  assert.deepEqual(
    inspect("const key = process.env.GITHUB_TOKEN;").map((f) => f.rule),
    ["no-client-provider-secrets"],
  );
  assert.deepEqual(
    inspect(
      "el.textContent = content; const ui = <div>{text}</div>; const mode = import.meta.env.MODE;",
    ),
    [],
  );
});

test("scripts including tests reject dynamic evaluation and interpolated shell commands", () => {
  for (const file of ["scripts/tool.mts", "scripts/tool.test.mts"]) {
    for (const source of ["eval(code)", "window.eval(code)", "new Function(code)"]) {
      assert.deepEqual(
        inspectJsTsSource(file, source).map((f) => f.rule),
        ["no-dangerous-dom-or-eval"],
      );
    }
    for (const source of [
      'exec("git " + args)',
      "execSync(`git ${args}`)",
      'import { exec as run } from "node:child_process"; run(cmd)',
    ]) {
      assert.deepEqual(
        inspectJsTsSource(file, source).map((f) => f.rule),
        ["no-unsafe-script-shell"],
      );
    }
    assert.deepEqual(
      inspectJsTsSource(
        file,
        'import { execFileSync } from "node:child_process"; execFileSync("git", ["status", arg]); JSON.parse(text);',
      ),
      [],
    );
  }
});

test("rejects Rust crate/multiline/expect safety lint bypasses and bare #[ignore] without doc-comment false positives", () => {
  const badRust = `
#![allow(clippy::unwrap_used)]
#[allow(
  clippy::await_holding_lock
)]
#[expect(unused_must_use)]
pub fn boom() {}
#[test] #[ignore]
fn skipped_test() {}
#[ignore = ""]
fn empty_reason_test() {}
`;
  const findings = inspectRustSource("crates\\machina-domain\\src\\lib.rs", badRust);
  assert.equal(findings.length, 5);

  const safeRust = `
/// Never use #[allow(clippy::unwrap_used)] in production code.
// reason: intentional platform-specific dead code stub
#[allow(dead_code)]
pub fn ok() {}
#[ignore = "requires WSL2 distro (#10)"]
fn wsl_test() {}
`;
  assert.deepEqual(inspectRustSource("crates/machina-domain/src/lib.rs", safeRust), []);
});

test("enforces hardened case-insensitive Tauri CSP and Playwright version parity", () => {
  for (const badCsp of [
    "default-src 'self' 'unsafe-eval'",
    "default-src 'self'; SCRIPT-SRC *",
    "default-src 'self'; script-src 'self' 'unsafe-inline'",
    "default-src 'self' 'unsafe-inline'",
    "script-src 'self'",
    "default-src 'self'; connect-src *",
  ]) {
    assert.ok(
      checkTauriCsp({ app: { security: { csp: badCsp } } }).length > 0,
      `Expected CSP failure for: ${badCsp}`,
    );
  }
  assert.equal(
    checkTauriCsp({
      app: {
        security: {
          csp: "default-src 'self'; connect-src 'self' ipc: http://ipc.localhost; style-src 'self' 'unsafe-inline'; img-src 'self' data:",
        },
      },
    }).length,
    0,
  );

  assert.equal(
    checkPlaywrightVersionParity(
      { devDependencies: { "playwright-core": "1.66.1" } },
      { devDependencies: { "@playwright/test": "1.65.0" } },
    ).length,
    1,
  );
});

test("current repository passes coding-agent quality and static security guard", () => {
  const { scannedCount, findings } = runRepositoryQualityGuard();
  assert.ok(scannedCount > 10, "Expected to scan repository source files");
  assert.deepEqual(findings, []);
});
