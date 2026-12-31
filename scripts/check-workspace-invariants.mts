import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { parse } from "smol-toml";
import { checkCapability, checkEdge, checkSources } from "./boundaries.mts";

const read = (path: string) => readFileSync(path, "utf8");
if (!process.argv.includes("--desktop-only")) {
  const { packages } = JSON.parse(
    execFileSync("cargo", ["metadata", "--no-deps", "--locked", "--format-version", "1"], {
      encoding: "utf8",
    }),
  );
  for (const pkg of packages) {
    const manifest = parse(read(pkg.manifest_path));
    const lints = manifest.lints;
    if (
      typeof lints !== "object" ||
      lints === null ||
      Array.isArray(lints) ||
      !("workspace" in lints) ||
      lints.workspace !== true
    ) {
      throw new Error(`${pkg.name} must inherit workspace lints`);
    }
    for (const dep of pkg.dependencies) {
      if (dep.kind !== "dev") checkEdge(pkg.name, dep.name);
    }
  }

  console.log(`Checked ${packages.length} workspace members`);
}
checkSources("apps/desktop/src");
checkSources("apps/desktop/tests");
const tauri = "apps/desktop/src-tauri";
const config = JSON.parse(read(`${tauri}/tauri.conf.json`));
if (JSON.stringify(config.app.security.capabilities) !== '["shell"]') {
  throw new Error("Only the local shell capability may be enabled");
}
checkCapability(JSON.parse(read(`${tauri}/capabilities/shell.json`)));
console.log("Checked desktop imports and shell capability");
