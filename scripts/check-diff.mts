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

// Classify both sides of renames. Only Rust inputs reach Cargo's owner resolver,
// where an unrelated script would otherwise force a workspace-wide run.
export function planDiff(paths: string[]) {
  const files = [...new Set(paths.map((file) => file.replaceAll("\\", "/")))];
  const stages = new Set<string>();
  const rustFiles: string[] = [];
  for (const file of files) {
    stages.add("guard");
    if (file.startsWith(".agents/skills/") || file === ".agents/skills.lock.json") {
      stages.add("skills");
      stages.add("navigation");
    } else if (file.endsWith(".md") || file.startsWith("docs/")) {
      stages.add("navigation");
    } else if (
      file.startsWith(`${protocol}/`) ||
      file.startsWith("apps/desktop/src/bindings/") ||
      file.startsWith("tests/compatibility/") ||
      file === "scripts/bindings.mts"
    ) {
      stages.add("bindings");
      stages.add("rust");
      stages.add("web");
      stages.add("desktop-tests");
      if (file.startsWith("scripts/")) stages.add("scripts");
      rustFiles.push(file.startsWith("tests/") ? file : protocol);
    } else if (
      file.startsWith("apps/desktop/src-tauri/") ||
      file.startsWith("apps/daemon/") ||
      file.startsWith("apps/wsl-relay/") ||
      file.startsWith("crates/") ||
      file.startsWith(".cargo/") ||
      file.startsWith("tests/guardrails/") ||
      file === "Cargo.lock" ||
      file.endsWith(".toml") ||
      file.endsWith(".rs")
    ) {
      stages.add("rust");
      rustFiles.push(file);
    } else if (file.startsWith("apps/desktop/")) {
      stages.add("web");
      if (!file.endsWith(".css")) stages.add("desktop-tests");
    } else if (file.startsWith("scripts/") || file.startsWith(".github/")) {
      stages.add("scripts");
      if (file === "scripts/skills.mts") stages.add("skills");
    } else {
      return { stages: checkStages, rustFiles: files };
    }
  }
  return { stages: order.filter((stage) => stages.has(stage)), rustFiles };
}
