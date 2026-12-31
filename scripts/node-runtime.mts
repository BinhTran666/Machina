import process from "node:process";

// Node 22.18+ and Node 24 strip erasable TypeScript natively. Older supported local
// Node 20.19+ runtimes load tsx after `just setup`; CI runs Node 24 natively.
export const nativeTypeScript = Boolean(process.features.typescript);

export function nodeArgs(...args: string[]): string[] {
  return nativeTypeScript ? args : ["--import", "tsx", ...args];
}
