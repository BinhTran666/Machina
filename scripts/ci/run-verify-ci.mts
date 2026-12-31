import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";

// oxlint-disable-next-line no-control-regex -- stripping ANSI color codes from Vitest/Playwright logs
const ANSI_RE = /\x1B\[[0-9;?]*[ -/]*[@-~]/g;
const PNPM_BANNER_RE = /^>\s+@[^\s]+@[^\s]+\s+/;
const RUST_RESULT_RE =
  /test result:\s+(ok|FAILED)\.\s+(\d+)\s+passed;\s+(\d+)\s+failed;\s+(\d+)\s+ignored;/;

export function stripAnsi(text) {
  return text.replace(ANSI_RE, "");
}

export function createVerifyTracker() {
  const state = {
    executedCommands: [],
    failedCommand: null,
    activeSection: "init",
    sawVitestTestFiles: false,
    vitestPassed: 0,
    vitestFailed: 0,
    vitestSkipped: 0,
    vitestTodo: 0,
    playwrightPassed: 0,
    playwrightFailed: 0,
    playwrightSkipped: 0,
    playwrightFlaky: 0,
    playwrightInterrupted: 0,
    playwrightDidNotRun: 0,
    rustPassed: 0,
    rustFailed: 0,
    rustIgnored: 0,
    rustAnyFailed: false,
    clippyProbePassed: false,
  };

  function processLine(rawLine) {
    const line = stripAnsi(rawLine).replace(/\r$/, "");

    const cmdMatch = /^>\s+(.+)$/.exec(line);
    if (cmdMatch && !PNPM_BANNER_RE.test(line)) {
      const cmd = cmdMatch[1].trim();
      if (/^(?:vitest|playwright|tsc|tauri)\b/.test(cmd)) {
        if (/^vitest\b/.test(cmd)) state.activeSection = "vitest";
        else if (/^playwright\b/.test(cmd)) state.activeSection = "playwright";
        return;
      }
      state.executedCommands.push(cmd);
      if (/run test:unit\b/.test(cmd)) {
        state.activeSection = "vitest";
        state.sawVitestTestFiles = false;
      } else if (/run test:e2e\b/.test(cmd)) {
        state.activeSection = "playwright";
      } else if (/^cargo test\b/.test(cmd)) {
        state.activeSection = "rust-test";
      } else if (/test-clippy\.mts\b/.test(cmd)) {
        state.activeSection = "clippy-probe";
      } else {
        state.activeSection = "other";
      }
      return;
    }

    const failMatch = /^Failed:\s+(.+)$/.exec(line);
    if (failMatch) {
      state.failedCommand = failMatch[1].trim();
      return;
    }

    const rustMatch = RUST_RESULT_RE.exec(line);
    if (rustMatch) {
      if (rustMatch[1] === "FAILED") state.rustAnyFailed = true;
      state.rustPassed += Number(rustMatch[2]);
      state.rustFailed += Number(rustMatch[3]);
      state.rustIgnored += Number(rustMatch[4]);
      return;
    }

    if (/Clippy rejected the production unwrap fixture/.test(line)) {
      state.clippyProbePassed = true;
      return;
    }

    if (/^\s*Test Files\s+\d+/.test(line)) {
      state.sawVitestTestFiles = true;
      return;
    }

    if (state.sawVitestTestFiles && /^\s*Tests\s+/.test(line)) {
      state.vitestPassed = Number(/(\d+)\s+passed\b/.exec(line)?.[1] ?? 0);
      state.vitestFailed = Number(/(\d+)\s+failed\b/.exec(line)?.[1] ?? 0);
      state.vitestSkipped = Number(/(\d+)\s+skipped\b/.exec(line)?.[1] ?? 0);
      state.vitestTodo = Number(/(\d+)\s+todo\b/.exec(line)?.[1] ?? 0);
      state.sawVitestTestFiles = false;
      return;
    }

    if (state.activeSection === "playwright" || state.activeSection === "init") {
      const pwPassed = /^\s*(\d+)\s+passed\s+\([^)]+\)\s*$/.exec(line);
      if (pwPassed) {
        state.playwrightPassed = Number(pwPassed[1]);
        return;
      }
      const pwFailed = /^\s*(\d+)\s+failed\s*$/.exec(line);
      if (pwFailed) {
        state.playwrightFailed = Number(pwFailed[1]);
        return;
      }
      const pwSkipped = /^\s*(\d+)\s+skipped\s*$/.exec(line);
      if (pwSkipped) {
        state.playwrightSkipped = Number(pwSkipped[1]);
        return;
      }
      const pwFlaky = /^\s*(\d+)\s+flaky\s*$/.exec(line);
      if (pwFlaky) {
        state.playwrightFlaky = Number(pwFlaky[1]);
        return;
      }
      const pwInterrupted = /^\s*(\d+)\s+interrupted\s*$/.exec(line);
      if (pwInterrupted) {
        state.playwrightInterrupted = Number(pwInterrupted[1]);
        return;
      }
      const pwDidNotRun = /^\s*(\d+)\s+did not run\s*$/.exec(line);
      if (pwDidNotRun) {
        state.playwrightDidNotRun = Number(pwDidNotRun[1]);
      }
    }
  }

  function finalize(exitCode) {
    const errors = [];
    if (exitCode !== 0) {
      errors.push(
        state.failedCommand
          ? `just verify exited ${exitCode} at: ${state.failedCommand}`
          : `just verify exited ${exitCode}`,
      );
    }

    if (state.rustAnyFailed || state.rustFailed > 0 || state.rustIgnored > 0) {
      errors.push(
        `Rust cargo test reported non-passing tests (passed=${state.rustPassed}, failed=${state.rustFailed}, ignored=${state.rustIgnored})`,
      );
    } else if (exitCode === 0 && state.rustPassed <= 0) {
      errors.push("Rust cargo test reported 0 passing tests or missing summary");
    }

    if (state.vitestFailed > 0 || state.vitestSkipped > 0 || state.vitestTodo > 0) {
      errors.push(
        `Desktop Vitest unit suite reported non-passing tests (failed=${state.vitestFailed}, skipped=${state.vitestSkipped}, todo=${state.vitestTodo})`,
      );
    } else if (exitCode === 0 && state.vitestPassed <= 0) {
      errors.push("Desktop Vitest unit suite reported 0 passing tests or missing summary");
    }

    if (
      state.playwrightFailed > 0 ||
      state.playwrightSkipped > 0 ||
      state.playwrightFlaky > 0 ||
      state.playwrightInterrupted > 0 ||
      state.playwrightDidNotRun > 0
    ) {
      errors.push(
        `Desktop Playwright E2E suite reported non-passing specs (failed=${state.playwrightFailed}, skipped=${state.playwrightSkipped}, flaky=${state.playwrightFlaky}, interrupted=${state.playwrightInterrupted}, didNotRun=${state.playwrightDidNotRun})`,
      );
    } else if (exitCode === 0 && state.playwrightPassed <= 0) {
      errors.push(
        "Desktop Playwright E2E suite reported 0 passing browser specs or missing summary",
      );
    }

    if (exitCode === 0 && !state.clippyProbePassed) {
      errors.push("Clippy unwrap-rejection probe confirmation was not observed in verify output");
    }

    const rustOk =
      state.rustPassed > 0 &&
      state.rustFailed === 0 &&
      state.rustIgnored === 0 &&
      !state.rustAnyFailed;

    return {
      ok: errors.length === 0,
      exitCode: errors.length === 0 ? 0 : exitCode || 1,
      executedCommands: state.executedCommands,
      failedCommand: state.failedCommand,
      counts: {
        vitestPassed: state.vitestPassed,
        vitestFailed: state.vitestFailed,
        vitestSkipped: state.vitestSkipped,
        vitestTodo: state.vitestTodo,
        playwrightPassed: state.playwrightPassed,
        playwrightFailed: state.playwrightFailed,
        playwrightSkipped: state.playwrightSkipped,
        playwrightFlaky: state.playwrightFlaky,
        playwrightInterrupted: state.playwrightInterrupted,
        playwrightDidNotRun: state.playwrightDidNotRun,
        rustPassed: state.rustPassed,
        rustFailed: state.rustFailed,
        rustIgnored: state.rustIgnored,
      },
      rustTestRan: rustOk,
      clippyProbePassed: state.clippyProbePassed,
      errors,
    };
  }

  return { processLine, finalize };
}

export function evaluateVerifyOutput(rawOutput, exitCode) {
  const tracker = createVerifyTracker();
  const normalized = rawOutput.replaceAll("\r\n", "\n");
  for (const line of normalized.split("\n")) {
    tracker.processLine(line);
  }
  return tracker.finalize(exitCode);
}

export function formatVerifySummary(evaluation, hostLabel = `${os.platform()}-${os.arch()}`) {
  const lines = [
    `## Native Verification (${hostLabel})`,
    "",
    `Verdict: **${evaluation.ok ? "PASS" : "FAIL"}**`,
    "",
    "| Check | Result |",
    "| --- | --- |",
    `| Commands executed | ${evaluation.executedCommands.length} |`,
    `| Desktop unit tests (Vitest) | ${evaluation.counts.vitestPassed} passed, ${evaluation.counts.vitestFailed} failed, ${evaluation.counts.vitestSkipped} skipped, ${evaluation.counts.vitestTodo} todo |`,
    `| Desktop browser specs (Playwright headless) | ${evaluation.counts.playwrightPassed} passed, ${evaluation.counts.playwrightFailed} failed, ${evaluation.counts.playwrightSkipped} skipped, ${evaluation.counts.playwrightFlaky} flaky |`,
    `| Rust workspace tests | ${evaluation.rustTestRan ? `${evaluation.counts.rustPassed} passed` : `FAIL/MISSING (passed=${evaluation.counts.rustPassed}, failed=${evaluation.counts.rustFailed}, ignored=${evaluation.counts.rustIgnored})`} |`,
    `| Clippy unwrap-rejection probe | ${evaluation.clippyProbePassed ? "PASS" : "MISSING/FAIL"} |`,
    "",
  ];

  if (!evaluation.ok) {
    lines.push("### Failures", "");
    for (const err of evaluation.errors) {
      lines.push(`- ${err}`);
    }
    lines.push(
      "",
      "### Reproduce locally",
      "",
      "```sh",
      evaluation.failedCommand ?? "just verify",
      "```",
      "",
    );
  }

  return lines.join("\n");
}

function attachLineStream(readable, target, onLine) {
  const decoder = new StringDecoder("utf8");
  let remainder = "";
  readable.on("data", (chunk) => {
    target.write(chunk);
    const text = remainder + decoder.write(chunk);
    const parts = text.split(/\r?\n/);
    remainder = parts.pop() ?? "";
    for (const part of parts) onLine(part);
  });
  return () => {
    const tail = remainder + decoder.end();
    if (tail) onLine(tail);
    remainder = "";
  };
}

function runVerifyInCi() {
  const hostLabel = process.env.RUNNER_OS
    ? `${process.env.RUNNER_OS} (${process.env.MATRIX_OS ?? os.arch()})`
    : `${os.platform()}-${os.arch()}`;
  const tracker = createVerifyTracker();

  const child = spawn("just", ["verify"], {
    stdio: ["ignore", "pipe", "pipe"],
    env: process.env,
  });

  const flushStdout = attachLineStream(child.stdout, process.stdout, tracker.processLine);
  const flushStderr = attachLineStream(child.stderr, process.stderr, tracker.processLine);

  child.on("error", (error) => {
    const message = `Failed to launch 'just verify': ${error.message}`;
    console.error(message);
    if (process.env.GITHUB_STEP_SUMMARY) {
      appendFileSync(
        process.env.GITHUB_STEP_SUMMARY,
        `## Native Verification (${hostLabel})\n\nVerdict: **FAIL**\n\n- ${message}\n\n`,
      );
    }
    process.exitCode = 1;
  });

  child.on("close", (code) => {
    flushStdout();
    flushStderr();
    const evaluation = tracker.finalize(code ?? 1);
    const summary = formatVerifySummary(evaluation, hostLabel);
    if (process.env.GITHUB_STEP_SUMMARY) {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
    }
    if (!evaluation.ok) {
      console.error(`\n${evaluation.errors.join("\n")}`);
      process.exitCode = evaluation.exitCode;
    }
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runVerifyInCi();
}
