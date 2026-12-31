import { createHash } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

export const VALID_THEMES = ["dark", "light", "high-contrast"];
export const DEFAULT_ACTUAL_DIR = path.resolve(".local/fixtures/actual");
export const DEFAULT_COMPARE_DIR = path.resolve(".local/fixtures/compare");
export const DEFAULT_RUNS_DIR = path.resolve(".local/fixtures/runs");
export const DEFAULT_REFS_DIRS = [
  path.resolve(".local/fixtures/refs"),
  path.resolve(".local/orca-ref/.cache/fixtures"),
];
export const DEFAULT_MCP_ALLOWED_REFS_DIRS = [...DEFAULT_REFS_DIRS, DEFAULT_ACTUAL_DIR];

export function resolveThemes(rawTheme = "dark"): string[] {
  if (rawTheme === "both") return ["dark", "light"];
  if (rawTheme === "all") return [...VALID_THEMES];
  if (VALID_THEMES.includes(rawTheme)) return [rawTheme];
  throw new Error(
    `Invalid theme "${rawTheme}". Expected dark, light, high-contrast, both, or all.`,
  );
}

function legacyFixtureSlug(id: string) {
  return id.replaceAll("/", "__").replaceAll(":", "--");
}

export function safeFixtureSlug(id: string) {
  if (typeof id !== "string" || id.length === 0) {
    throw new Error("Fixture id must be a non-empty string.");
  }
  if (id.includes("..") || id.includes("\\") || !/^[A-Za-z0-9._:/-]+$/.test(id)) {
    throw new Error(`Unsafe fixture id: "${id}".`);
  }
  const readable = legacyFixtureSlug(id);
  const digest = createHash("sha256").update(id).digest("hex").slice(0, 8);
  return `${readable}.${digest}`;
}

// Iterative two-pointer glob matcher (linear for normal patterns, zero regex backtracking).
export function matchGlob(pattern: string, value: string) {
  const collapsed = pattern.replace(/\*+/g, "*");
  let p = 0;
  let v = 0;
  let star = -1;
  let match = 0;
  while (v < value.length) {
    if (p < collapsed.length && collapsed[p] === value[v]) {
      p += 1;
      v += 1;
    } else if (p < collapsed.length && collapsed[p] === "*") {
      star = p;
      match = v;
      p += 1;
    } else if (star !== -1) {
      p = star + 1;
      match += 1;
      v = match;
    } else {
      return false;
    }
  }
  while (p < collapsed.length && collapsed[p] === "*") p += 1;
  return p === collapsed.length;
}

export function matchFixtureIds(allIds: string[], patterns: string[]) {
  const matched = new Set<string>();
  const missing: string[] = [];
  for (const pattern of patterns) {
    let found = false;
    if (pattern.includes("*")) {
      for (const id of allIds) {
        if (matchGlob(pattern, id)) {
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

export function fixtureShotPath(outDir: string, id: string, theme: string) {
  const slug = safeFixtureSlug(id);
  const safeTheme = resolveThemes(theme)[0];
  return path.join(outDir, `${slug}.${safeTheme}.png`);
}

export function compareShotPath(outDir: string, id: string, theme: string) {
  const slug = safeFixtureSlug(id);
  const safeTheme = resolveThemes(theme)[0];
  return path.join(outDir, `${slug}.${safeTheme}.compare.png`);
}

export function assertSafeLocalReferencePath(
  rawPath: string,
  { checkAds = true }: { checkAds?: boolean } = {},
) {
  if (typeof rawPath !== "string" || rawPath.length === 0) {
    throw new Error("Reference path must be a non-empty string.");
  }
  // Reject Windows UNC paths and device namespaces lexically before any filesystem syscall
  // so Windows cannot initiate outbound SMB authentication.
  if (/^[\\/]{2}/.test(rawPath)) {
    throw new Error(`Refusing UNC or device path: "${rawPath}".`);
  }
  if (checkAds) {
    // Reject NTFS Alternate Data Streams (any colon after an optional drive-letter prefix).
    const withoutDrive = rawPath.replace(/^[A-Za-z]:/, "");
    if (withoutDrive.includes(":")) {
      throw new Error(`Refusing path with alternate data stream colon: "${rawPath}".`);
    }
  }
}

function normalizeForCompare(resolvedPath: string) {
  return process.platform === "win32" ? resolvedPath.toLowerCase() : resolvedPath;
}

function isInsideAnyRoot(filePath: string, roots: string[]) {
  const realNative = realpathSync.native ?? realpathSync;
  const resolvedFile = realNative(filePath);
  if (!statSync(resolvedFile).isFile()) return false;
  const normalizedFile = normalizeForCompare(resolvedFile);
  for (const root of roots) {
    if (!existsSync(root)) continue;
    const normalizedRoot = normalizeForCompare(realNative(root));
    const rel = path.relative(normalizedRoot, normalizedFile);
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) return true;
  }
  return false;
}

export function resolveReferencePng(
  refArg: string,
  theme: string,
  refsDirs: string[] = DEFAULT_REFS_DIRS,
  { restrictToRefs = false }: { restrictToRefs?: boolean } = {},
) {
  const isPngPath = typeof refArg === "string" && refArg.toLowerCase().endsWith(".png");
  assertSafeLocalReferencePath(refArg, { checkAds: isPngPath });
  if (isPngPath) {
    const direct = path.resolve(refArg);
    if (!existsSync(direct)) {
      throw new Error(`Reference PNG not found: ${direct}`);
    }
    if (restrictToRefs && !isInsideAnyRoot(direct, refsDirs)) {
      throw new Error(
        `Reference PNG must live inside an allowed fixture reference directory: ${refArg}`,
      );
    }
    if (!statSync(direct).isFile()) {
      throw new Error(`Reference PNG is not a regular file: ${refArg}`);
    }
    return direct;
  }
  const slug = safeFixtureSlug(refArg);
  const legacy = legacyFixtureSlug(refArg);
  const safeTheme = resolveThemes(theme)[0];
  const candidates: string[] = [];
  for (const dir of refsDirs) {
    candidates.push(
      path.join(dir, `${slug}.${safeTheme}.png`),
      path.join(dir, `${legacy}.${safeTheme}.png`),
      path.join(dir, `${legacy}-${safeTheme}.png`),
      path.join(dir, `${legacy}.png`),
      path.join(dir, refArg.replaceAll(":", "--"), `${safeTheme}.png`),
      path.join(dir, `${refArg.replaceAll(":", "--")}.png`),
    );
  }
  const hit = candidates.find((candidate) => {
    if (!existsSync(candidate)) return false;
    return restrictToRefs ? isInsideAnyRoot(candidate, refsDirs) : statSync(candidate).isFile();
  });
  if (!hit) {
    throw new Error(
      `No reference PNG found for "${refArg}" (${safeTheme}). Checked:\n${candidates.join("\n")}`,
    );
  }
  return hit;
}
