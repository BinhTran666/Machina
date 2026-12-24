import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
  for (const file of [...new Set([...changed, ...untracked])].sort()) {
    hash.update(`file:${file}\0`);
    const full = path.join(root, file);
    if (existsSync(full)) {
      hash.update(readFileSync(full));
    } else {
      hash.update("<deleted>");
    }
    hash.update("\0");
  }
  return hash.digest("hex");
}

export function isStageCached(cache, stage, digest) {
  return cache[stage] === digest;
}
