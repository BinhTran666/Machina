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

export type InlineLinkIndex = {
  readonly parens: ReadonlyMap<number, number>;
  readonly angles: ReadonlyMap<number, number>;
};

/**
 * Pre-indexes balanced link destination delimiters in a single O(n) pass so
 * repeated unclosed `[a](` or `![a](` sequences never rescan the same suffix.
 */
export function buildInlineLinkIndex(text: string): InlineLinkIndex {
  const parens = new Map<number, number>();
  const angles = new Map<number, number>();
  if (!text.includes("[") || !text.includes("(")) {
    return { parens, angles };
  }

  const openParens: number[] = [];
  let openAngle = -1;

  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (c === "\n") {
      openParens.length = 0;
      openAngle = -1;
      continue;
    }
    if (c === " " || c === "\t") {
      openParens.length = 0;
      continue;
    }
    if (c === "(") {
      openParens.push(i);
    } else if (c === ")") {
      const openIdx = openParens.pop();
      if (openIdx !== undefined) {
        parens.set(openIdx, i);
      }
    } else if (c === "<") {
      openAngle = i;
    } else if (c === ">") {
      if (openAngle !== -1 && text[i + 1] === ")") {
        angles.set(openAngle, i);
      }
      openAngle = -1;
    }
  }

  return { parens, angles };
}

/**
 * Linear scanner for `[label](destination)` starting at the `[` index.
 * Supports `<...>` destinations and balanced parentheses via a prebuilt index.
 */
export function scanLinkSyntax(
  text: string,
  openBracketIndex: number,
  linkIndex?: InlineLinkIndex,
): ParsedLinkSyntax | null {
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

  const index = linkIndex ?? buildInlineLinkIndex(text);
  const openParen = labelEnd + 1;
  const destStart = labelEnd + 2;

  if (text[destStart] === "<") {
    const angleClose = index.angles.get(destStart);
    if (angleClose === undefined) return null;
    return {
      label: text.slice(openBracketIndex + 1, labelEnd),
      destination: text.slice(destStart + 1, angleClose),
      nextCursor: angleClose + 2,
    };
  }

  const closeParen = index.parens.get(openParen);
  if (closeParen === undefined) return null;
  return {
    label: text.slice(openBracketIndex + 1, labelEnd),
    destination: text.slice(destStart, closeParen),
    nextCursor: closeParen + 1,
  };
}
