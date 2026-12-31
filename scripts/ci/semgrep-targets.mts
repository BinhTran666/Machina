import { readdirSync } from "node:fs";
import path from "node:path";

const UNKNOWN_SEMGREP_TS_EXTENSION = /\.(?:mts|cts)$/i;

/**
 * Semgrep 1.190 skips `.mts` and `.cts` during directory discovery. Explicit
 * targets plus `--scan-unknown-extensions` make the configured TypeScript rules
 * parse them, so keep the target paths POSIX-normalized and relative to `base`.
 */
export function collectSemgrepExplicitTargets(root: string, base = root): string[] {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && UNKNOWN_SEMGREP_TS_EXTENSION.test(entry.name))
    .map((entry) =>
      path.relative(base, path.join(entry.parentPath, entry.name)).replaceAll("\\", "/"),
    )
    .sort();
}
