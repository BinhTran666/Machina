import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

type CiPathOptions = {
  toolsOnly?: boolean;
  homeDir?: string;
  platform?: NodeJS.Platform;
  resolvePnpmStore?: () => string;
};

type ToolPaths = {
  tools_dir: string;
  uv_cache_dir: string;
};

type FullPaths = ToolPaths & {
  pnpm_store: string;
  playwright_dir: string;
};

export function resolveCiPaths(options: CiPathOptions & { toolsOnly: true }): ToolPaths;
export function resolveCiPaths(options?: CiPathOptions): FullPaths;
export function resolveCiPaths({
  toolsOnly = false,
  homeDir = os.homedir(),
  platform = process.platform,
  resolvePnpmStore,
}: CiPathOptions = {}): ToolPaths | FullPaths {
  const cacheBase = path.join(homeDir, ".cache");
  const toolsDir = path.join(cacheBase, "machina-ci-tools");
  const uvCacheDir = path.join(cacheBase, "machina-uv");

  if (toolsOnly) {
    return {
      tools_dir: toolsDir,
      uv_cache_dir: uvCacheDir,
    };
  }

  let pnpmStore;
  if (typeof resolvePnpmStore === "function") {
    pnpmStore = resolvePnpmStore();
  } else {
    const storeProc = spawnSync("corepack", ["pnpm", "store", "path"], {
      shell: platform === "win32",
      encoding: "utf8",
    });
    if (storeProc.error || storeProc.status !== 0) {
      throw new Error(
        `Failed to resolve pnpm store path: ${storeProc.error?.message ?? storeProc.stderr.trim()}`,
      );
    }
    pnpmStore = storeProc.stdout
      .trim()
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .at(-1);
  }

  if (!pnpmStore) {
    throw new Error("corepack pnpm store path returned empty output");
  }

  return {
    pnpm_store: pnpmStore,
    playwright_dir: path.join(cacheBase, "machina-playwright"),
    tools_dir: toolsDir,
    uv_cache_dir: uvCacheDir,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const toolsOnly = process.argv.includes("--tools-only");
  const outputs = resolveCiPaths({ toolsOnly });

  if (process.env.GITHUB_OUTPUT) {
    const lines = Object.entries(outputs).map(([k, v]) => `${k}=${v}`);
    appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join("\n")}\n`);
  }
  if (!toolsOnly && outputs.playwright_dir && process.env.GITHUB_ENV) {
    appendFileSync(process.env.GITHUB_ENV, `PLAYWRIGHT_BROWSERS_PATH=${outputs.playwright_dir}\n`);
  }

  console.log(JSON.stringify(outputs, null, 2));
}
