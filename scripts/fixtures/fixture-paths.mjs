import { existsSync } from "node:fs";
import path from "node:path";

export const VALID_THEMES = ["dark", "light", "high-contrast"];
export const DEFAULT_ACTUAL_DIR = path.resolve(".local/fixtures/actual");
export const DEFAULT_COMPARE_DIR = path.resolve(".local/fixtures/compare");
export const DEFAULT_REFS_DIRS = [
  path.resolve(".local/fixtures/refs"),
  path.resolve(".local/orca-ref/.cache/fixtures"),
];

export function resolveThemes(rawTheme = "dark") {
  if (rawTheme === "both") return ["dark", "light"];
  if (rawTheme === "all") return [...VALID_THEMES];
  if (VALID_THEMES.includes(rawTheme)) return [rawTheme];
  throw new Error(
    `Invalid theme "${rawTheme}". Expected dark, light, high-contrast, both, or all.`,
  );
}

export function safeFixtureSlug(id) {
  if (typeof id !== "string" || id.length === 0) {
    throw new Error("Fixture id must be a non-empty string.");
  }
  if (id.includes("..") || id.includes("\\") || !/^[A-Za-z0-9._:/-]+$/.test(id)) {
    throw new Error(`Unsafe fixture id: "${id}".`);
  }
  return id.replaceAll("/", "__").replaceAll(":", "--");
}

function globToRegExp(pattern) {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*");
  return new RegExp(`^${escaped}$`);
}

export function matchFixtureIds(allIds, patterns) {
  const matched = new Set();
  const missing = [];
  for (const pattern of patterns) {
    let found = false;
    if (pattern.includes("*")) {
      const re = globToRegExp(pattern);
      for (const id of allIds) {
        if (re.test(id)) {
          matched.add(id);
          found = true;
        }
      }
    } else if (allIds.includes(pattern)) {
      matched.add(pattern);
      found = true;
    } else {
      const prefix = `${pattern}:`;
      for (const id of allIds) {
        if (id.startsWith(prefix)) {
          matched.add(id);
          found = true;
        }
      }
    }
    if (!found) missing.push(pattern);
  }
  return { ids: [...matched].sort(), missing };
}

export function fixtureShotPath(outDir, id, theme) {
  const slug = safeFixtureSlug(id);
  const safeTheme = resolveThemes(theme)[0];
  return path.join(outDir, `${slug}.${safeTheme}.png`);
}

export function compareShotPath(outDir, id, theme) {
  const slug = safeFixtureSlug(id);
  const safeTheme = resolveThemes(theme)[0];
  return path.join(outDir, `${slug}.${safeTheme}.compare.png`);
}

export function resolveReferencePng(refArg, theme, refsDirs = DEFAULT_REFS_DIRS) {
  if (typeof refArg !== "string" || refArg.length === 0) {
    throw new Error("Reference PNG path or fixture id is required.");
  }
  const direct = path.resolve(refArg);
  if (refArg.toLowerCase().endsWith(".png")) {
    if (!existsSync(direct)) {
      throw new Error(`Reference PNG not found: ${direct}`);
    }
    return direct;
  }
  const slug = safeFixtureSlug(refArg);
  const safeTheme = resolveThemes(theme)[0];
  const candidates = [];
  for (const dir of refsDirs) {
    candidates.push(
      path.join(dir, `${slug}.${safeTheme}.png`),
      path.join(dir, `${slug}-${safeTheme}.png`),
      path.join(dir, `${slug}.png`),
      path.join(dir, refArg.replaceAll(":", "--"), `${safeTheme}.png`),
      path.join(dir, `${refArg.replaceAll(":", "--")}.png`),
    );
  }
  const hit = candidates.find((candidate) => existsSync(candidate));
  if (!hit) {
    throw new Error(
      `No reference PNG found for "${refArg}" (${safeTheme}). Checked:\n${candidates.join("\n")}`,
    );
  }
  return hit;
}
