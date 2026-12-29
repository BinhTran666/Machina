import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = ".agents/skills";
const pinned = JSON.parse(readFileSync(".agents/skills.lock.json", "utf8"));
const groups = new Map([
  ["workflow", ["machina-plan", "machina-implement", "machina-diagnose", "machina-pr"]],
  [
    "planning",
    ["grill-with-docs", "grilling", "domain-modeling", "to-spec", "to-tickets", "triage"],
  ],
  [
    "engineering",
    [
      "codebase-design",
      "tdd",
      "diagnosing-bugs",
      "principle-boundary-discipline",
      "principle-type-system-discipline",
    ],
  ],
  ["rust", ["rust-skills"]],
  ["acp", ["agent-client-protocol"]],
  ["tauri", ["tauri-ipc", "tauri-security", "tauri-window"]],
  ["security", ["tauri-security", "principle-boundary-discipline"]],
  [
    "frontend",
    [
      "typescript-best-practices",
      "vercel-react-best-practices",
      "vercel-composition-patterns",
      "frontend-design-review",
      "diffs",
    ],
  ],
  [
    "design",
    [
      "animation-vocabulary",
      "ask-emil",
      "ask-sonner",
      "break-ui",
      "choreograph",
      "emil-design-eng",
      "fix-layout-shift",
      "improve-animations",
      "learn-taste",
      "pick-ui-library",
      "prototype",
      "ui-research",
    ],
  ],
  ["mcp", ["mcp-builder"]],
  ["review", ["coderabbit-autofix"]],
]);

// Include the relative path and normalized text hash of every file, even scripts.
function digest(dir) {
  const sum = createHash("sha256");
  const files = readdirSync(dir, { recursive: true, withFileTypes: true });
  const paths = [];
  for (const entry of files) {
    if (entry.isSymbolicLink()) throw new Error(`Unexpected symlink in ${dir}`);
    if (entry.isFile()) {
      paths.push(
        join(entry.parentPath, entry.name)
          .replaceAll("\\", "/")
          .slice(dir.length + 1),
      );
    }
  }
  for (const path of paths.sort()) {
    const data = readFileSync(join(dir, path), "utf8").replaceAll("\r\n", "\n");
    sum.update(`${path}\0${createHash("sha256").update(data).digest("hex")}\n`);
  }
  return sum.digest("hex");
}

function check() {
  const names = new Set([...groups.values()].flat());
  for (const name of [...Object.keys(pinned), ...readdirSync(root)]) {
    if (!names.has(name)) throw new Error(`Unlisted skill: ${name}`);
  }
  for (const name of names) {
    const dir = `${root}/${name}`;
    const file = readFileSync(`${dir}/SKILL.md`, "utf8").replaceAll("\r\n", "\n");
    const header = /^---\n([\s\S]+?)\n---\n/.exec(file)?.[1];
    if (!header?.split("\n").includes(`name: ${name}`) || !/^description:\s*\S/m.test(header)) {
      throw new Error(`Invalid skill header: ${name}`);
    }
    if (groups.get("workflow").includes(name)) continue;
    const pin = pinned[name];
    if (
      !pin?.repo ||
      !pin.path ||
      !pin.license ||
      !/^[0-9a-f]{40}$/.test(pin.commit) ||
      digest(dir) !== pin.sha256
    ) {
      throw new Error(
        `Check provenance and local edits for ${name} against .agents/skills.lock.json`,
      );
    }
  }
  console.log(
    `Verified ${names.size} skills including ${Object.keys(pinned).length} pinned imports`,
  );
}

const topic = process.argv[2] ?? "all";
if (topic === "--check") check();
else if (topic === "all") {
  for (const [group, names] of groups) console.log(group, names.join(", "));
} else if (groups.has(topic)) {
  for (const name of groups.get(topic)) console.log(`${root}/${name}/SKILL.md`);
} else throw new Error("Run just skills for available groups");
