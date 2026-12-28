import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

export const PINNED_TOOLS = {
  actionlint: {
    version: "1.7.12",
    archive: "actionlint_1.7.12_linux_amd64.tar.gz",
    url: "https://github.com/rhysd/actionlint/releases/download/v1.7.12/actionlint_1.7.12_linux_amd64.tar.gz",
    sha256: "8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8",
    binaryName: "actionlint",
  },
  zizmor: {
    version: "1.33.1",
    archive: "zizmor-x86_64-unknown-linux-gnu.tar.gz",
    url: "https://github.com/zizmorcore/zizmor/releases/download/v1.33.1/zizmor-x86_64-unknown-linux-gnu.tar.gz",
    sha256: "3e6a301c7a820a2501915f5a9de8c0486da82bdec7965f068477538a98743d43",
    binaryName: "zizmor",
  },
  gitleaks: {
    version: "8.30.1",
    archive: "gitleaks_8.30.1_linux_x64.tar.gz",
    url: "https://github.com/gitleaks/gitleaks/releases/download/v8.30.1/gitleaks_8.30.1_linux_x64.tar.gz",
    sha256: "551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb",
    binaryName: "gitleaks",
  },
};

export function assertSupportedHost(platform = process.platform, arch = process.arch) {
  if (platform !== "linux" || arch !== "x64") {
    throw new Error(
      `install-pinned-tool.mjs pins linux-x64 CI archives; unsupported host ${platform}-${arch}`,
    );
  }
}

export function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

export function verifyArchiveChecksum(filePath, expectedSha256) {
  const actual = sha256File(filePath);
  if (actual !== expectedSha256) {
    throw new Error(`SHA256 mismatch for ${filePath}: expected ${expectedSha256}, got ${actual}`);
  }
  return actual;
}

function findExtractedBinary(dir, binaryName) {
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (entry.isFile() && entry.name === binaryName) {
      return path.join(entry.parentPath, entry.name);
    }
  }
  return null;
}

async function downloadFile(url, dest) {
  const response = await fetch(url, { redirect: "follow" });
  if (!response.ok) {
    throw new Error(`Download failed (${response.status}) for ${url}`);
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  writeFileSync(dest, buffer);
}

async function installTool(name, cacheDir, binDir) {
  assertSupportedHost();
  const spec = PINNED_TOOLS[name];
  if (!spec) {
    throw new Error(
      `Unknown pinned tool '${name}'. Known: ${Object.keys(PINNED_TOOLS).join(", ")}`,
    );
  }

  mkdirSync(cacheDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  const archivePath = path.join(cacheDir, spec.archive);

  if (existsSync(archivePath)) {
    try {
      verifyArchiveChecksum(archivePath, spec.sha256);
    } catch {
      rmSync(archivePath, { force: true });
    }
  }

  if (!existsSync(archivePath)) {
    await downloadFile(spec.url, archivePath);
    try {
      verifyArchiveChecksum(archivePath, spec.sha256);
    } catch (error) {
      rmSync(archivePath, { force: true });
      throw error;
    }
  }

  const stageDir = path.join(binDir, `.extract-${name}-${process.pid}`);
  mkdirSync(stageDir, { recursive: true });
  try {
    execFileSync("tar", ["-xzf", archivePath, "-C", stageDir], { stdio: "inherit" });
    const extracted = findExtractedBinary(stageDir, spec.binaryName);
    if (!extracted) {
      throw new Error(
        `Archive ${spec.archive} did not contain expected binary '${spec.binaryName}'`,
      );
    }
    const targetBin = path.join(binDir, spec.binaryName);
    copyFileSync(extracted, targetBin);
    chmodSync(targetBin, 0o755);
    console.log(`Installed ${name} v${spec.version} (sha256 verified) -> ${targetBin}`);
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}

async function main() {
  const names = process.argv.slice(2).filter((arg) => !arg.startsWith("--"));
  if (names.length === 0) {
    throw new Error(`Specify one or more tools: ${Object.keys(PINNED_TOOLS).join(", ")}`);
  }
  const cacheDir =
    process.env.MACHINA_CI_TOOLS_CACHE || path.join(os.homedir(), ".cache", "machina-ci-tools");
  const binDir = process.env.MACHINA_CI_TOOLS_BIN || path.join(os.homedir(), ".local", "bin");

  for (const name of names) {
    await installTool(name, cacheDir, binDir);
  }
  if (process.env.GITHUB_PATH) {
    appendFileSync(process.env.GITHUB_PATH, `${binDir}\n`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
  });
}
