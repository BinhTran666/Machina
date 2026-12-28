import assert from "node:assert/strict";
import test from "node:test";
import { evaluateVerifyOutput, formatVerifySummary } from "./run-verify-ci.mjs";

const PASSING_VERIFY_LOG = [
  "> node scripts/skills.mjs --check",
  "  Tests unrelated log decoy line before Vitest",
  "> cargo test --locked --workspace --all-targets",
  "test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s",
  "test result: ok. 4 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.01s",
  "> corepack pnpm --filter @machina/desktop run test:unit",
  "> @machina/desktop@0.1.0 test:unit /workspace/apps/desktop",
  "> vitest run",
  " \x1b[2mTest Files\x1b[22m  \x1b[1m\x1b[32m4 passed\x1b[39m\x1b[22m (4)",
  "      \x1b[2mTests\x1b[22m  \x1b[1m\x1b[32m29 passed\x1b[39m\x1b[22m (29)",
  "> corepack pnpm --filter @machina/desktop run test:e2e",
  "> @machina/desktop@0.1.0 test:e2e /workspace/apps/desktop",
  "> playwright test",
  "Running 11 tests using 1 worker",
  "  11 passed (14.2s)",
  "> node scripts/test-clippy.mjs",
  "Clippy rejected the production unwrap fixture",
].join("\r\n");

test("passes on ANSI+CRLF verify output with nonzero Vitest, Playwright, Rust, and Clippy probe (ignoring decoy lines and pnpm banners)", () => {
  const result = evaluateVerifyOutput(PASSING_VERIFY_LOG, 0);
  assert.equal(result.ok, true, result.errors.join("; "));
  assert.equal(result.counts.vitestPassed, 29);
  assert.equal(result.counts.playwrightPassed, 11);
  assert.equal(result.counts.rustPassed, 4);
  assert.equal(result.executedCommands.length, 5);
  assert.match(formatVerifySummary(result, "Linux"), /Verdict: \*\*PASS\*\*/);
});

test("fails cleanly on early verify failure without noisy missing-downstream errors", () => {
  const earlyFail = "> cargo fmt --all --check\nFailed: cargo fmt --all --check\n";
  const result = evaluateVerifyOutput(earlyFail, 1);
  assert.equal(result.ok, false);
  assert.equal(result.failedCommand, "cargo fmt --all --check");
  assert.equal(result.errors.length, 1);
  assert.match(formatVerifySummary(result), /cargo fmt --all --check/);
});

test("fails on Rust 0-passed, partial Rust failure, or ignored Rust tests", () => {
  const rustZero = PASSING_VERIFY_LOG.replace("4 passed; 0 failed", "0 passed; 0 failed");
  assert.equal(evaluateVerifyOutput(rustZero, 0).ok, false);

  const rustPartialFail = PASSING_VERIFY_LOG.replace(
    "test result: ok. 4 passed; 0 failed",
    "test result: FAILED. 3 passed; 1 failed",
  );
  const partialRes = evaluateVerifyOutput(rustPartialFail, 1);
  assert.equal(partialRes.ok, false);
  assert.equal(partialRes.rustTestRan, false);

  const rustIgnored = PASSING_VERIFY_LOG.replace("0 ignored", "1 ignored");
  assert.equal(evaluateVerifyOutput(rustIgnored, 0).ok, false);
});

test("fails when desktop Vitest or Playwright report zero, failed, skipped, todo, flaky, interrupted, or did-not-run tests", () => {
  const zeroUnit = PASSING_VERIFY_LOG.replace("29 passed", "0 passed");
  assert.equal(evaluateVerifyOutput(zeroUnit, 0).ok, false);

  const todoUnit = PASSING_VERIFY_LOG.replace("29 passed", "28 passed | 1 todo");
  assert.equal(evaluateVerifyOutput(todoUnit, 0).ok, false);

  for (const badLine of [
    "  1 skipped\r\n  10 passed (14.2s)",
    "  1 flaky\r\n  10 passed (14.2s)",
    "  1 interrupted\r\n  10 passed (14.2s)",
    "  2 did not run\r\n  9 passed (14.2s)",
    "",
  ]) {
    const mutated = PASSING_VERIFY_LOG.replace("  11 passed (14.2s)", badLine);
    assert.equal(
      evaluateVerifyOutput(mutated, 0).ok,
      false,
      `Expected failure for Playwright summary: ${badLine}`,
    );
  }
});

test("fails when Clippy rejection probe is missing on exit 0", () => {
  const noClippy = PASSING_VERIFY_LOG.replace("Clippy rejected the production unwrap fixture", "");
  assert.equal(evaluateVerifyOutput(noClippy, 0).ok, false);
});
