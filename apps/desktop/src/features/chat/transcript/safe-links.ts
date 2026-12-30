export type SafeLinkResult =
  | { readonly ok: true; readonly href: string }
  | { readonly ok: false; readonly rawScheme: string };

const ALLOWED_PROTOCOLS = new Set(["https:", "http:", "mailto:"]);
const SCHEME_PREFIX_PATTERN = /^([A-Za-z][A-Za-z0-9+.-]*):/;

function isBidiControlCode(code: number): boolean {
  return (
    code === 0x061c ||
    code === 0x200e ||
    code === 0x200f ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069)
  );
}

function hasBidiControl(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    if (isBidiControlCode(value.charCodeAt(index))) return true;
  }
  return false;
}

function hasAsciiControl(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function stripBidiControls(text: string): string {
  let out = "";
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (!isBidiControlCode(code)) {
      out += text[index];
    }
  }
  return out;
}

/**
 * Validates Markdown link destinations strictly against https, http, and mailto.
 * Rejects control characters, bidi overrides, protocol-relative paths, and unsafe schemes.
 */
export function validateSafeLinkUrl(rawUrl: string): SafeLinkResult {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) return { ok: false, rawScheme: "empty" };
  if (hasBidiControl(trimmed)) return { ok: false, rawScheme: "bidi" };
  if (hasAsciiControl(trimmed)) return { ok: false, rawScheme: "control" };
  if (trimmed.startsWith("//")) return { ok: false, rawScheme: "relative" };

  try {
    const parsed = new URL(trimmed);
    const protocol = parsed.protocol.toLowerCase();
    if (ALLOWED_PROTOCOLS.has(protocol)) {
      return { ok: true, href: parsed.href };
    }
    return { ok: false, rawScheme: protocol.replace(/:$/, "") || "invalid" };
  } catch {
    const match = SCHEME_PREFIX_PATTERN.exec(trimmed);
    return { ok: false, rawScheme: match?.[1]?.toLowerCase() ?? "invalid" };
  }
}

export type ParsedLinkSyntax = {
  readonly label: string;
  readonly destination: string;
  readonly nextCursor: number;
};

/**
 * Linear scanner for `[label](destination)` starting at the `[` index.
 * Supports `<...>` destinations and single-level balanced parentheses.
 */
export function scanLinkSyntax(text: string, openBracketIndex: number): ParsedLinkSyntax | null {
  let labelEnd = -1;
  for (let i = openBracketIndex + 1; i < text.length; i += 1) {
    const c = text[i];
    if (c === "\n" || c === "[") return null;
    if (c === "]") {
      labelEnd = i;
      break;
    }
  }
  if (labelEnd === -1 || text[labelEnd + 1] !== "(") return null;

  const destStart = labelEnd + 2;
  if (text[destStart] === "<") {
    const angleClose = text.indexOf(">", destStart + 1);
    if (angleClose === -1 || text[angleClose + 1] !== ")") return null;
    const destination = text.slice(destStart + 1, angleClose);
    if (destination.includes("\n")) return null;
    return {
      label: text.slice(openBracketIndex + 1, labelEnd),
      destination,
      nextCursor: angleClose + 2,
    };
  }

  let parenDepth = 0;
  for (let i = destStart; i < text.length; i += 1) {
    const c = text[i];
    if (c === "\n" || (c === " " && parenDepth === 0)) return null;
    if (c === "(") {
      parenDepth += 1;
    } else if (c === ")") {
      if (parenDepth === 0) {
        return {
          label: text.slice(openBracketIndex + 1, labelEnd),
          destination: text.slice(destStart, i),
          nextCursor: i + 1,
        };
      }
      parenDepth -= 1;
    }
  }
  return null;
}
