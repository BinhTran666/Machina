import { randomBytes } from "node:crypto";

// Matches ANSI CSI and OSC escape sequences that can spoof terminal output.
// oxlint-disable-next-line no-control-regex -- intentionally stripping ANSI escape sequences from untrusted text
const ANSI_ESCAPE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g;
// Preserve line breaks and tabs in bodies. Remove remaining terminal and format controls.
const CONTROL_CHARS = /(?![\n\t])[\p{Cc}\p{Cf}\u{e0000}-\u{e007f}]/gu;

export function createBoundaryNonce() {
  return randomBytes(6).toString("hex");
}

export function sanitizeUntrustedText(raw) {
  const input = String(raw ?? "").replace(/\r\n?/g, "\n");
  let strippedCount = 0;
  const countAndStrip = (text, regex) =>
    text.replace(regex, () => {
      strippedCount += 1;
      return "";
    });
  let text = countAndStrip(input, ANSI_ESCAPE);
  text = countAndStrip(text, CONTROL_CHARS);
  return { text, strippedCount };
}

export function formatUntrustedLine(raw) {
  const { text, strippedCount } = sanitizeUntrustedText(raw);
  const singleLine = text.replace(/[\n\t\u2028\u2029]+/g, " ").trim();
  return strippedCount > 0
    ? `${singleLine} [stripped ${strippedCount} hidden control char(s)]`
    : singleLine;
}

export function wrapUntrustedBlock(label, raw, { nonce = createBoundaryNonce() } = {}) {
  const safeLabel = String(label)
    .toUpperCase()
    .replace(/[^A-Z0-9_]/g, "_");
  const open = `<<<UNTRUSTED_GITHUB_${safeLabel}_${nonce}>>>`;
  const close = `<<<END_UNTRUSTED_GITHUB_${safeLabel}_${nonce}>>>`;
  const { text, strippedCount } = sanitizeUntrustedText(raw);
  const neutralized = text
    .replaceAll(open, "[neutralized-open]")
    .replaceAll(close, "[neutralized-close]");
  const notice =
    strippedCount > 0
      ? `[warning: stripped ${strippedCount} hidden control/escape sequence(s) from untrusted data]\n`
      : "";
  return `${open}\n${notice}${neutralized}\n${close}`;
}
