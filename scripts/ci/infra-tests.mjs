import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export function discover(paths) {
  const tests = paths
    .filter((file) => file.endsWith(".test.mjs") && !file.split(/[\\/]/).includes("node_modules"))
    .sort();
  if (!tests.length) throw new Error("No infrastructure tests found in scripts/");
  return tests;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const files = discover(readdirSync("scripts", { recursive: true })).map((file) =>
    path.join("scripts", file),
  );
  const child = spawnSync(process.execPath, ["--test", ...files], { stdio: "inherit" });
  if (child.error) throw child.error;
  process.exitCode = child.status ?? 1;
}
