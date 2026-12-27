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

export function computeWorkspaceHash(stage, root = process.cwd()) {
  const hash = createHash("sha256");
  hash.update(`stage:${stage}\0`);
  const head = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
  hash.update(`head:${head}\0`);
  const changed = execFileSync("git", ["diff", "--name-only", "-z", "HEAD"], {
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
  // Policy reads apps/desktop/src directly, so include ignored files inside it too.
  const extra =
    stage === "policy" ? collectFilesRecursively(path.join(root, "apps/desktop/src"), root) : [];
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

export function recordStagePass(cache, stage, beforeDigest, afterDigest, cachePath) {
  if (!beforeDigest || beforeDigest !== afterDigest) return false;
  cache[stage] = beforeDigest;
  writeCache(cache, cachePath);
  return true;
}
