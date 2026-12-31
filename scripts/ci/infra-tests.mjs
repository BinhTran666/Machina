import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export function discover(paths, { nodeOnly = false } = {}) {
  const tests = paths
    .filter((file) => file.endsWith(".test.mjs") && !file.split(/[\\/]/).includes("node_modules"))
    .filter((file) => !nodeOnly || !file.endsWith(".native.test.mjs"))
    .sort();
  if (!tests.length) throw new Error("No infrastructure tests found in scripts/");
  return tests;
}

// Use adjacent suites when every edited script has one. Shared configuration,
// removed tests and scripts without a matching suite need broader coverage.
export function nodeSuites(changes, paths = readdirSync("scripts", { recursive: true })) {
  const all = discover(paths, { nodeOnly: true }).map(
    (file) => `scripts/${file.replaceAll("\\", "/")}`,
  );
  const selected = new Set();
  for (const file of changes) {
    if (file.startsWith(".github/")) return all;
    if (!file.startsWith("scripts/")) continue;
    const suite = file.replace(/(?:\.test)?\.mjs$/, ".test.mjs");
    if (!all.includes(suite)) return all;
    selected.add(suite);
  }
  return [...selected];
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const files = discover(readdirSync("scripts", { recursive: true })).map((file) =>
    path.join("scripts", file),
  );
  const child = spawnSync(process.execPath, ["--test", ...files], { stdio: "inherit" });
  if (child.error) throw child.error;
  process.exitCode = child.status ?? 1;
}
