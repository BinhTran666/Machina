export function isMacPlatform(userAgent?: string): boolean {
  const ua = userAgent ?? (typeof navigator === "undefined" ? "" : navigator.userAgent);
  return ua.includes("Mac");
}

export function modKeyLabel(isMac = isMacPlatform()): string {
  return isMac ? "⌘" : "Ctrl";
}

export function shiftKeyLabel(isMac = isMacPlatform()): string {
  return isMac ? "⇧" : "Shift";
}

export function isModKeyPressed(
  event: Pick<KeyboardEvent, "metaKey" | "ctrlKey">,
  isMac = isMacPlatform(),
): boolean {
  return isMac ? event.metaKey : event.ctrlKey;
}
