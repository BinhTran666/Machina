import { execFileSync, execSync } from "node:child_process";

export function badScript(arg) {
  // ruleid: machina-no-script-shell-interpolation
  return execSync(`git status ${arg}`);
}

export function safeScript(arg) {
  // ok: machina-no-script-shell-interpolation
  return execFileSync("git", ["status", arg]);
}
