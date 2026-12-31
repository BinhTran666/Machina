import { lstatSync, readdirSync } from "node:fs";
import path from "node:path";

const SKIPPED_DIRECTORIES = new Set(["node_modules", "target", "dist", "build"]);

function walk(dir, baseDir, targets) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIPPED_DIRECTORIES.has(entry.name)) continue;
      walk(full, baseDir, targets);
    } else if (entry.isFile() && entry.name.endsWith(".mts")) {
      targets.push(path.relative(baseDir, full).replaceAll("\\", "/"));
    }
  }
}

export function collectMtsScriptTargets(baseDir = ".") {
  const scriptsRoot = path.join(baseDir, "scripts");
  let stats;
  try {
    stats = lstatSync(scriptsRoot);
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return [];
    throw error;
  }
  if (!stats.isDirectory()) return [];

  const targets = [];
  walk(scriptsRoot, baseDir, targets);
  return targets.sort();
}
