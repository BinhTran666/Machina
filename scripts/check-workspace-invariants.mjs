import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { parse } from "smol-toml";
import { checkCapability, checkEdge, checkSources } from "./boundaries.mjs";

const read = (path) => readFileSync(path, "utf8");
const { packages } = JSON.parse(
  execFileSync("cargo", ["metadata", "--no-deps", "--locked", "--format-version", "1"], {
    encoding: "utf8",
  }),
);
for (const pkg of packages) {
  if (parse(read(pkg.manifest_path)).lints?.workspace !== true) {
    throw new Error(`${pkg.name} must inherit workspace lints`);
  }
  for (const dep of pkg.dependencies) {
    if (dep.kind !== "dev") checkEdge(pkg.name, dep.name);
  }
}

checkSources("apps/desktop/src");
checkSources("apps/desktop/tests");
const tauri = "apps/desktop/src-tauri";
const config = JSON.parse(read(`${tauri}/tauri.conf.json`));
if (JSON.stringify(config.app.security.capabilities) !== '["shell"]') {
  throw new Error("Only the local shell capability may be enabled");
}
checkCapability(JSON.parse(read(`${tauri}/capabilities/shell.json`)));
console.log(`Checked ${packages.length} workspace members, desktop imports and shell capability`);
