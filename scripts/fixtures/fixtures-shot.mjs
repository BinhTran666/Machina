#!/usr/bin/env node
// Usage: node scripts/fixtures/fixtures-shot.mjs <id|glob>... [--theme dark|light|high-contrast|both|all] [--scale 1] [--out dir] [--json]
//        node scripts/fixtures/fixtures-shot.mjs --list [--json]
import path from "node:path";
import process from "node:process";
import { parseArgs } from "node:util";
import { DEFAULT_ACTUAL_DIR, resolveThemes } from "./fixture-paths.mjs";
import { withFixtureSession } from "./fixture-runner.mjs";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    theme: { type: "string", default: "dark" },
    scale: { type: "string", default: "1" },
    out: { type: "string" },
    list: { type: "boolean", default: false },
    json: { type: "boolean", default: false },
  },
});

async function main() {
  if (!values.list && positionals.length === 0) {
    console.error(
      "Usage: node scripts/fixtures/fixtures-shot.mjs <id|glob>... [--theme dark|light|both|all] [--scale 1] | --list",
    );
    process.exitCode = 2;
    return;
  }

  const themes = resolveThemes(values.theme);
  const scale = Number(values.scale);
  const outDir = values.out ? path.resolve(values.out) : DEFAULT_ACTUAL_DIR;
  const startedAt = performance.now();

  await withFixtureSession(async (session) => {
    if (values.list) {
      const fixtures = await session.listFixtures();
      for (const fixture of fixtures) {
        console.log(values.json ? JSON.stringify(fixture) : `${fixture.id}\t${fixture.file}`);
      }
      return;
    }

    const payload = await session.screenshotFixtures({ ids: positionals, themes, scale, outDir });
    const hasFailure =
      Boolean(payload.error) ||
      payload.results.some((result) => Boolean(result.error) || result.pageErrors.length > 0);
    if (hasFailure) process.exitCode = 1;

    if (values.json) {
      console.log(
        JSON.stringify({ ...payload, totalMs: Math.round(performance.now() - startedAt) }),
      );
      return;
    }
    if (payload.error) {
      console.error(payload.error);
      console.error(`Known fixtures: ${payload.knownIds?.join(", ")}`);
      return;
    }
    for (const result of payload.results) {
      if (result.error) {
        console.error(`FAIL ${result.id} [${result.theme}]: ${result.error}`);
      } else {
        console.log(`${path.relative(process.cwd(), result.path)} (${result.ms}ms)`);
      }
      for (const pageError of result.pageErrors) {
        console.error(`  page error (${result.id}): ${pageError.split("\n")[0]}`);
      }
    }
  });
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
