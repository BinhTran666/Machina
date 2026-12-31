import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { productionDeps, review } from "./review-signals.mjs";

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
}
const sha = process.env.REVIEW_BASE;
const base = sha && /^[a-f0-9]{40}$/.test(sha) && !/^0+$/.test(sha) ? sha : "HEAD";
const changes = new Set(
  [
    ...git("diff", "--no-renames", "--name-only", "-z", base, "--").split("\0"),
    ...git("ls-files", "--others", "--exclude-standard", "-z").split("\0"),
  ].filter(Boolean),
);
const files = git("ls-files", "--cached", "--others", "--exclude-standard", "-z")
  .split("\0")
  .filter((file) => file && existsSync(file));
const sources = files.filter(
  (file) =>
    /^(?:apps\/desktop\/(src|tests)|scripts)\/.*\.(?:tsx?|mjs)$/.test(file) &&
    !file.includes("/bindings/") &&
    !file.includes(".fixture."),
);
const warnings = review(sources.map((file) => [file, readFileSync(file, "utf8")]));
const manifests = new Set(git("ls-tree", "--name-only", "-r", "-z", base).split("\0"));
for (const file of files) {
  if (!changes.has(file) || !/(?:^|\/)(?:Cargo\.toml|package\.json)$/.test(file)) continue;
  const old = new Set(
    productionDeps(file, manifests.has(file) ? git("show", `${base}:${file}`) : ""),
  );
  for (const dep of productionDeps(file, readFileSync(file, "utf8"))) {
    if (!old.has(dep)) {
      warnings.push({
        file,
        line: 1,
        rule: "production-dependency",
        message: `Review new runtime dependency ${dep}`,
      });
    }
  }
}

function escapeCommand(value) {
  return value
    .replaceAll("%", "%25")
    .replaceAll("\r", "%0D")
    .replaceAll("\n", "%0A")
    .replaceAll(",", "%2C")
    .replaceAll(":", "%3A");
}
for (const { file, line, rule, message } of warnings) {
  if (process.env.GITHUB_ACTIONS && changes.has(file)) {
    console.log(
      `::warning file=${escapeCommand(file)},line=${line},title=${rule}::${escapeCommand(message)}`,
    );
  } else {
    console.log(`[review/${rule}] ${file}:${line} ${message}`);
  }
}
console.log(
  `Review only: ${warnings.length} warning(s) across ${sources.length} source files. Checking unused dependencies, files and exports with Knip.`,
);
