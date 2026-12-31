export function nodeArgs(...args: string[]): string[] {
  return process.features.typescript ? args : ["--import", "tsx", ...args];
}
