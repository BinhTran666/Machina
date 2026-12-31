import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

export const DEFAULT_CACHE_PATH = ".local/check-diff-cache.json";

export function readCache(cachePath = DEFAULT_CACHE_PATH) {
  if (!existsSync(cachePath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(cachePath, "utf8"));
    return typeof parsed === "object" && parsed !== null ? parsed : {};
  } catch {
    return {};
  }
}

export function writeCache(cache, cachePath = DEFAULT_CACHE_PATH) {
  mkdirSync(path.dirname(cachePath), { recursive: true });
  writeFileSync(cachePath, `${JSON.stringify(cache, null, 2)}\n`);
}

function hashEntry(hash, fullPath) {
  let stat;
  try {
    stat = lstatSync(fullPath);
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      hash.update("<deleted>");
      return;
    }
    throw error;
  }
  if (stat.isSymbolicLink()) {
    hash.update(`<symlink:${readlinkSync(fullPath)}>`);
  } else if (stat.isFile()) {
    hash.update(readFileSync(fullPath));
  } else {
    hash.update(`<other:${stat.mode}>`);
  }
}

function collectFilesRecursively(dir, root) {
  if (!existsSync(dir)) return [];
  const results = [];
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (entry.isFile() || entry.isSymbolicLink()) {
      const full = path.join(entry.parentPath, entry.name);
      results.push(path.relative(root, full).replaceAll("\\", "/"));
    }
  }
  return results;
}

const DESKTOP_INPUT_FILES = [
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  ".oxfmtrc.json",
  ".oxlintrc.json",
  "oxlint.design-system.json",
  "apps/desktop/package.json",
  "apps/desktop/tsconfig.json",
  "apps/desktop/tsconfig.test.json",
  "apps/desktop/vite.config.ts",
  "apps/desktop/vite.fixtures.config.ts",
  "apps/desktop/vitest.config.ts",
  "apps/desktop/playwright.config.ts",
  "apps/desktop/fixtures.html",
  "apps/desktop/index.html",
];

function extraInputsForStage(stage, root) {
  if (stage === "policy") {
    return [
      ...collectFilesRecursively(path.join(root, "apps/desktop/src"), root),
      ...collectFilesRecursively(path.join(root, "apps/desktop/tests"), root),
    ];
  }
  if (stage === "web") {
    return [
      ...collectFilesRecursively(path.join(root, "apps/desktop/src"), root),
      ...collectFilesRecursively(path.join(root, "apps/desktop/tests"), root),
      ...DESKTOP_INPUT_FILES,
    ];
  }
  if (stage === "desktop-tests") {
    return [
      ...collectFilesRecursively(path.join(root, "apps/desktop/src"), root),
      ...collectFilesRecursively(path.join(root, "apps/desktop/tests"), root),
      ...collectFilesRecursively(path.join(root, "scripts/fixtures"), root),
      ...DESKTOP_INPUT_FILES,
    ];
  }
  return [];
}

export function computeWorkspaceHash(stage, root = process.cwd(), env = process.env) {
  const hash = createHash("sha256");
  hash.update(`stage:${stage}\0`);
  if (stage === "policy" || stage === "web" || stage === "desktop-tests") {
    hash.update(`node:${process.version}\0`);
  }
  if (stage === "desktop-tests") {
    hash.update(`env:MACHINA_FIXTURES_BROWSER:${env.MACHINA_FIXTURES_BROWSER ?? ""}\0`);
    hash.update(`env:PLAYWRIGHT_BROWSERS_PATH:${env.PLAYWRIGHT_BROWSERS_PATH ?? ""}\0`);
    hash.update(`env:LOCALAPPDATA:${env.LOCALAPPDATA ?? ""}\0`);
    hash.update(`env:PROGRAMFILES:${env.PROGRAMFILES ?? ""}\0`);
    hash.update(`env:PROGRAMFILES(X86):${env["PROGRAMFILES(X86)"] ?? ""}\0`);
    hash.update(`env:CI:${env.CI ?? ""}\0`);
  }
  const head = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
  hash.update(`head:${head}\0`);
  const changed = execFileSync("git", ["diff", "--name-only", "--no-renames", "-z", "HEAD"], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  })
    .split("\0")
    .filter(Boolean);
  const untracked = execFileSync("git", ["ls-files", "--others", "--exclude-standard", "-z"], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  })
    .split("\0")
    .filter(Boolean);
  // Policy, web and desktop-tests read desktop sources/configs directly, so include ignored files too.
  const extra = extraInputsForStage(stage, root);
  for (const file of [...new Set([...changed, ...untracked, ...extra])].sort()) {
    hash.update(`file:${file}\0`);
    hashEntry(hash, path.join(root, file));
    hash.update("\0");
  }
  return hash.digest("hex");
}

export function isStageCached(cache, stage, digest) {
  return cache[stage] === digest;
}

export function recordStagePass(
  cache,
  stage,
  beforeDigest,
  afterDigest,
  cachePath = DEFAULT_CACHE_PATH,
) {
  if (!beforeDigest || beforeDigest !== afterDigest) return false;
  cache[stage] = beforeDigest;
  writeCache(cache, cachePath);
  return true;
}
