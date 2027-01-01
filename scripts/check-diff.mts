export const checkStages = ["policy", "rust", "web", "desktop-tests"];

const order = [
  "guard",
  "navigation",
  "skills",
  "scripts",
  "bindings",
  "rust",
  "web",
  "desktop-tests",
];
const protocol = "crates/machina-ipc-protocol";

const APPROVED_ROOT_DOCS = new Set([
  "AGENTS.md",
  "CODE_OF_CONDUCT.md",
  "CONTRIBUTING.md",
  "README.md",
  "SECURITY.md",
  "THIRD_PARTY_NOTICES.md",
]);

const NESTED_AGENTS_DOC_RE = /^(?:apps|crates|docs)\/(?:[^/]+\/)*AGENTS\.md$/;
const APPROVED_DOCS_MD_RE = /^docs\/(?!research\/).+\.md$/;
const SKILL_PREFIX_RE = /^\.agents\/skills\/([a-z0-9-]+)\/(.+)$/;

// Reject traversal, absolute paths, drive/stream colons, backslashes, and controls.
export function isSafeRepoPath(rawPath: string): boolean {
  if (!rawPath || rawPath.startsWith("/") || rawPath.startsWith("~") || rawPath.endsWith("/")) {
    return false;
  }
  if (rawPath.includes("\\") || rawPath.includes(":")) return false;
  for (let i = 0; i < rawPath.length; i += 1) {
    const code = rawPath.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  const segments = rawPath.split("/");
  return segments.every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

function classifySkillPath(relPath: string) {
  if (relPath === "scripts" || relPath.startsWith("scripts/") || relPath.includes("/scripts/")) {
    return { allowed: false, category: "executable-skill", reason: "skill-scripts-directory" };
  }
  if (relPath.endsWith(".md")) {
    return { allowed: true, category: "skill-doc", reason: "skill-markdown" };
  }
  if (
    relPath === "agents/openai.yaml" ||
    relPath === "metadata.json" ||
    relPath === "LICENSE" ||
    relPath === "LICENSE.txt"
  ) {
    return { allowed: true, category: "skill-metadata", reason: "inert-skill-metadata" };
  }
  return { allowed: false, category: "skill-other", reason: "non-inert-skill-file" };
}

export function classifyCiDocOrSkillPath(rawPath: string) {
  if (!isSafeRepoPath(rawPath)) {
    return { allowed: false, category: "unsafe", reason: "unsafe-path" };
  }
  if (APPROVED_ROOT_DOCS.has(rawPath) || NESTED_AGENTS_DOC_RE.test(rawPath)) {
    return { allowed: true, category: "doc", reason: "approved-doc" };
  }
  if (APPROVED_DOCS_MD_RE.test(rawPath)) {
    return { allowed: true, category: "doc", reason: "docs-markdown" };
  }
  const skillMatch = SKILL_PREFIX_RE.exec(rawPath);
  if (skillMatch) return classifySkillPath(skillMatch[2]);
  return { allowed: false, category: "other", reason: "outside-docs-skills-allowlist" };
}

function isProtocolInput(file: string) {
  return (
    file.startsWith(`${protocol}/`) ||
    file.startsWith("apps/desktop/src/bindings/") ||
    file.startsWith("tests/compatibility/") ||
    file === "scripts/bindings.mts"
  );
}

function isRustInput(file: string) {
  return (
    file.startsWith("apps/desktop/src-tauri/") ||
    file.startsWith("apps/daemon/") ||
    file.startsWith("apps/wsl-relay/") ||
    file.startsWith("crates/") ||
    file.startsWith(".cargo/") ||
    file.startsWith("tests/guardrails/") ||
    file === "Cargo.lock" ||
    file.endsWith(".toml") ||
    file.endsWith(".rs")
  );
}

function addLocalStages(file: string, stages: Set<string>, rustFiles: string[]): boolean {
  if (file === ".agents/skills.lock.json") {
    stages.add("skills");
    stages.add("navigation");
    return true;
  }
  if (file.startsWith(".agents/skills/")) {
    if (!classifyCiDocOrSkillPath(file).allowed) return false;
    stages.add("skills");
    stages.add("navigation");
    return true;
  }
  if (file.endsWith(".md") || file.startsWith("docs/")) {
    stages.add("navigation");
    return true;
  }
  if (isProtocolInput(file)) {
    stages.add("bindings");
    stages.add("rust");
    stages.add("web");
    stages.add("desktop-tests");
    if (file.startsWith("scripts/")) stages.add("scripts");
    rustFiles.push(file.startsWith("tests/") ? file : protocol);
    return true;
  }
  if (isRustInput(file)) {
    stages.add("rust");
    rustFiles.push(file);
    return true;
  }
  if (file.startsWith("apps/desktop/")) {
    stages.add("web");
    if (!file.endsWith(".css")) stages.add("desktop-tests");
    return true;
  }
  if (file.startsWith("scripts/") || file.startsWith(".github/")) {
    stages.add("scripts");
    if (file === "scripts/skills.mts") stages.add("skills");
    return true;
  }
  return false;
}

// Classify both sides of renames. Only Rust inputs reach Cargo's owner resolver,
// where an unrelated script would otherwise force a workspace-wide run.
export function planDiff(paths: string[]) {
  const files = [...new Set(paths.map((file) => file.replaceAll("\\", "/")))];
  const stages = new Set<string>();
  const rustFiles: string[] = [];
  for (const file of files) {
    stages.add("guard");
    if (!addLocalStages(file, stages, rustFiles)) {
      return { stages: checkStages, rustFiles: files };
    }
  }
  return { stages: order.filter((stage) => stages.has(stage)), rustFiles };
}
