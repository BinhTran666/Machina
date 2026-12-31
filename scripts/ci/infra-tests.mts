import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { nodeArgs } from "../node-runtime.mts";

export function discover(paths: string[], { nodeOnly = false }: { nodeOnly?: boolean } = {}) {
  const tests = [
    ...new Set(
      paths
        .filter(
          (file) => file.endsWith(".test.mts") && !file.split(/[\\/]/).includes("node_modules"),
        )
        .filter((file) => !nodeOnly || !file.endsWith(".native.test.mts")),
    ),
  ].sort();
  if (!tests.length) throw new Error("No infrastructure tests found in scripts/");
  return tests;
}

// Use adjacent suites when every edited script has one. Shared configuration,
// removed tests and scripts without a matching suite need broader coverage.
export function nodeSuites(
  changes: string[],
  paths: string[] = readdirSync("scripts", { recursive: true, encoding: "utf8" }),
) {
  const all = discover(paths, { nodeOnly: true }).map(
    (file) => `scripts/${file.replaceAll("\\", "/")}`,
  );
  const selected = new Set<string>();
  for (const file of changes) {
    if (file.startsWith(".github/")) return all;
    if (!file.startsWith("scripts/")) continue;
    const suite = file.replace(/(?:\.test)?\.mts$/, ".test.mts");
    if (!all.includes(suite)) return all;
    selected.add(suite);
  }
  return [...selected];
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const files = discover(readdirSync("scripts", { recursive: true, encoding: "utf8" })).map(
    (file) => path.join("scripts", file),
  );
  const child = spawnSync(process.execPath, nodeArgs("--test", ...files), {
    stdio: "inherit",
  });
  if (child.error) throw child.error;
  process.exitCode = child.status ?? 1;
}
