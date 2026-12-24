import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const file = "apps/desktop/src/bindings/bindings.ts";
const generated = execFileSync(
  "cargo",
  ["run", "--locked", "--quiet", "-p", "machina-ipc-protocol", "--example", "bindings"],
  { encoding: "utf8" },
).replaceAll("\r\n", "\n");
if (process.argv[2] === "--check") {
  if (readFileSync(file, "utf8").replaceAll("\r\n", "\n") !== generated) {
    throw new Error("Shell bindings changed. Run just codegen and review the result.");
  }
} else {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, generated);
}
