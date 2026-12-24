#!/usr/bin/env node
// Usage: node scripts/fixtures/fixtures-compare.mjs <machina-id> <ref-png-or-id> [--theme dark|light|both] [--scale 1] [--ref-label Orca] [--out dir] [--json]
import path from "node:path";
import process from "node:process";
import { parseArgs } from "node:util";
import {
  compareShotPath,
  DEFAULT_ACTUAL_DIR,
  DEFAULT_COMPARE_DIR,
  resolveReferencePng,
  resolveThemes,
} from "./fixture-paths.mjs";
import { withFixtureSession } from "./fixture-runner.mjs";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    theme: { type: "string", default: "dark" },
    scale: { type: "string", default: "1" },
    "ref-label": { type: "string", default: "Reference" },
    out: { type: "string" },
    json: { type: "boolean", default: false },
  },
});

async function main() {
  const [machinaId, refArg] = positionals;
  if (!machinaId || !refArg) {
    console.error(
      "Usage: node scripts/fixtures/fixtures-compare.mjs <machina-id> <ref-png-or-id> [--theme dark|light|both] [--scale 1] [--ref-label Orca]",
    );
    process.exitCode = 2;
    return;
  }

  const themes = resolveThemes(values.theme);
  const scale = Number(values.scale);
  const outDir = values.out ? path.resolve(values.out) : DEFAULT_COMPARE_DIR;
  const comparisons = [];

  await withFixtureSession(async (session) => {
    const payload = await session.screenshotFixtures({
      ids: [machinaId],
      themes,
      scale,
      outDir: DEFAULT_ACTUAL_DIR,
    });
    if (payload.error) {
      throw new Error(payload.error);
    }
    for (const shot of payload.results) {
      if (shot.error || shot.pageErrors.length > 0) {
        comparisons.push({
          id: shot.id,
          theme: shot.theme,
          error: shot.error ?? "Fixture produced console/page errors.",
          pageErrors: shot.pageErrors,
        });
        process.exitCode = 1;
        continue;
      }
      const refPath = resolveReferencePng(refArg, shot.theme);
      const outPath = compareShotPath(outDir, shot.id, shot.theme);
      const stitched = await session.stitchSideBySide({
        refPath,
        actualPath: shot.path,
        outPath,
        refLabel: values["ref-label"],
        actualLabel: `Machina (${shot.theme})`,
        theme: shot.theme,
      });
      comparisons.push({
        id: shot.id,
        theme: shot.theme,
        refPath,
        actualPath: shot.path,
        comparePath: stitched.path,
        width: stitched.width,
        height: stitched.height,
        capturedAt: new Date().toISOString(),
        pageErrors: shot.pageErrors,
      });
    }
  });

  if (values.json) {
    console.log(JSON.stringify({ comparisons }));
    return;
  }
  for (const item of comparisons) {
    if (item.error) {
      console.error(`FAIL ${item.id} [${item.theme}]: ${item.error}`);
      for (const pageError of item.pageErrors ?? []) {
        console.error(`  page error: ${pageError.split("\n")[0]}`);
      }
    } else {
      console.log(
        `${path.relative(process.cwd(), item.comparePath)} (${item.width}x${item.height}, ${item.capturedAt})`,
      );
    }
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
