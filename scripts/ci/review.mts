import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { newWarnings, productionDeps, review } from "./review-signals.mts";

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
function isSource(file: string) {
  return (
    /^(?:apps\/desktop\/(src|tests)|scripts)\/.*\.[cm]?[jt]sx?$/.test(file) &&
    !file.includes("/bindings/") &&
    !file.includes(".fixture.")
  );
}
const sources = new Map<string, string>(
  files.filter(isSource).map((file): [string, string] => [file, readFileSync(file, "utf8")]),
);
const warnings = review([...sources]);
const baseFiles = new Set(git("ls-tree", "--name-only", "-r", "-z", base).split("\0"));
for (const file of files) {
  if (!changes.has(file) || !/(?:^|\/)(?:Cargo\.toml|package\.json)$/.test(file)) continue;
  const old = new Set(
    productionDeps(file, baseFiles.has(file) ? git("show", `${base}:${file}`) : ""),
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
const annotations = new Set();
if (process.env.GITHUB_ACTIONS) {
  const previous: Array<[string, string]> = [...baseFiles]
    .filter(isSource)
    .map((file): [string, string] => [
      file,
      changes.has(file) ? git("show", `${base}:${file}`) : (sources.get(file) ?? ""),
    ]);
  for (const warning of newWarnings(review(previous), warnings)) annotations.add(warning);
}
for (const warning of warnings) {
  const { file, line, rule, message } = warning;
  if (annotations.has(warning) && changes.has(file)) {
    console.log(
      `::warning file=${escapeCommand(file)},line=${line},title=${rule}::${escapeCommand(message)}`,
    );
  } else {
    console.log(`[review/${rule}] ${file}:${line} ${message}`);
  }
}
console.log(
  `Review only: ${warnings.length} warning(s) across ${sources.size} source files. Checking unused dependencies, files and exports with Knip.`,
);
