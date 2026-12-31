import { buildInlineLinkIndex, scanLinkSyntax, validateSafeLinkUrl } from "./transcript/safe-links";

export type InlineSegment =
  | { readonly kind: "text"; readonly id: string; readonly text: string }
  | { readonly kind: "code"; readonly id: string; readonly text: string }
  | { readonly kind: "strong"; readonly id: string; readonly text: string }
  | {
      readonly kind: "link";
      readonly id: string;
      readonly text: string;
      readonly label: string;
      readonly href: string;
    }
  | {
      readonly kind: "blocked_link";
      readonly id: string;
      readonly text: string;
      readonly label: string;
      readonly rawScheme: string;
    };

export type ListItemBlock = {
  readonly id: string;
  readonly segments: readonly InlineSegment[];
};

export type MarkdownBlock =
  | {
      readonly kind: "paragraph";
      readonly id: string;
      readonly segments: readonly InlineSegment[];
    }
  | {
      readonly kind: "heading";
      readonly id: string;
      readonly level: 1 | 2 | 3;
      readonly segments: readonly InlineSegment[];
    }
  | {
      readonly kind: "code";
      readonly id: string;
      readonly language: string;
      readonly code: string;
      readonly closed: boolean;
    }
  | {
      readonly kind: "list";
      readonly id: string;
      readonly ordered: boolean;
      readonly items: readonly ListItemBlock[];
    };

const FENCE_OPEN_PATTERN = /^```([^\s`]*)\s*$/;
const FENCE_CLOSE_PATTERN = /^```\s*$/;
const HEADING_PATTERN = /^(#{1,3})\s+(.+)$/;
const UNORDERED_ITEM_PATTERN = /^[-*]\s+(.+)$/;
const ORDERED_ITEM_PATTERN = /^\d+\.\s+(.+)$/;

/**
 * Tokenizes inline `code`, **bold**, safe links, and blocked links/images.
 * Raw HTML is never parsed and is always emitted as plain text segments.
 */
export function parseInlineSegments(text: string, keyPrefix: string): readonly InlineSegment[] {
  const segments: InlineSegment[] = [];
  const linkIndex = buildInlineLinkIndex(text);
  let cursor = 0;
  let segmentIndex = 0;
  let plainStart = 0;

  const pushPlain = (end: number) => {
    if (end <= plainStart) return;
    segments.push({
      kind: "text",
      id: `${keyPrefix}:t${segmentIndex}`,
      text: text.slice(plainStart, end),
    });
    segmentIndex += 1;
  };

  while (cursor < text.length) {
    const ch = text[cursor];
    if (ch === "`") {
      const closeIndex = text.indexOf("`", cursor + 1);
      if (closeIndex !== -1) {
        pushPlain(cursor);
        segments.push({
          kind: "code",
          id: `${keyPrefix}:c${segmentIndex}`,
          text: text.slice(cursor + 1, closeIndex),
        });
        segmentIndex += 1;
        cursor = closeIndex + 1;
        plainStart = cursor;
        continue;
      }
    }

    if (ch === "*" && text[cursor + 1] === "*") {
      const closeIndex = text.indexOf("**", cursor + 2);
      if (closeIndex > cursor + 2) {
        pushPlain(cursor);
        segments.push({
          kind: "strong",
          id: `${keyPrefix}:s${segmentIndex}`,
          text: text.slice(cursor + 2, closeIndex),
        });
        segmentIndex += 1;
        cursor = closeIndex + 2;
        plainStart = cursor;
        continue;
      }
    }

    if (ch === "!" && text[cursor + 1] === "[") {
      const parsed = scanLinkSyntax(text, cursor + 1, linkIndex);
      if (parsed) {
        pushPlain(cursor);
        const check = validateSafeLinkUrl(parsed.destination);
        const imgLabel = parsed.label.length > 0 ? parsed.label : "image";
        segments.push({
          kind: "blocked_link",
          id: `${keyPrefix}:img${segmentIndex}`,
          text: imgLabel,
          label: imgLabel,
          rawScheme: check.ok ? "image" : check.rawScheme,
        });
        segmentIndex += 1;
        cursor = parsed.nextCursor;
        plainStart = cursor;
        continue;
      }
    }

    if (ch === "[") {
      const parsed = scanLinkSyntax(text, cursor, linkIndex);
      if (parsed) {
        pushPlain(cursor);
        const check = validateSafeLinkUrl(parsed.destination);
        if (check.ok) {
          const linkLabel = parsed.label.length > 0 ? parsed.label : check.href;
          segments.push({
            kind: "link",
            id: `${keyPrefix}:a${segmentIndex}`,
            text: linkLabel,
            label: linkLabel,
            href: check.href,
          });
        } else {
          const blockedLabel = parsed.label.length > 0 ? parsed.label : "link";
          segments.push({
            kind: "blocked_link",
            id: `${keyPrefix}:b${segmentIndex}`,
            text: blockedLabel,
            label: blockedLabel,
            rawScheme: check.rawScheme,
          });
        }
        segmentIndex += 1;
        cursor = parsed.nextCursor;
        plainStart = cursor;
        continue;
      }
    }

    cursor += 1;
  }

  pushPlain(text.length);
  return segments;
}

/**
 * Parses a safe subset of Markdown into structured blocks with deterministic keys.
 * Unclosed fenced code blocks stay rendered as code while streaming.
 * Raw HTML markup stays literal text and is never trusted or executed.
 */
export function parseMarkdownBlocks(text: string, keyPrefix: string): readonly MarkdownBlock[] {
  if (text.length === 0) return [];
  const lines = text.replaceAll("\r\n", "\n").split("\n");
  const blocks: MarkdownBlock[] = [];
  let blockIndex = 0;
  let lineIndex = 0;

  const nextId = (tag: string): string => {
    const id = `${keyPrefix}:${tag}${blockIndex}`;
    blockIndex += 1;
    return id;
  };

  while (lineIndex < lines.length) {
    const line = lines[lineIndex] ?? "";
    const trimmed = line.trim();

    if (trimmed.length === 0) {
      lineIndex += 1;
      continue;
    }

    const fenceMatch = FENCE_OPEN_PATTERN.exec(trimmed);
    if (fenceMatch) {
      const language = fenceMatch[1] ?? "";
      const codeLines: string[] = [];
      let closed = false;
      lineIndex += 1;
      while (lineIndex < lines.length) {
        const candidate = lines[lineIndex] ?? "";
        if (FENCE_CLOSE_PATTERN.test(candidate.trim())) {
          closed = true;
          lineIndex += 1;
          break;
        }
        codeLines.push(candidate);
        lineIndex += 1;
      }
      blocks.push({
        kind: "code",
        id: nextId("code"),
        language,
        code: codeLines.join("\n"),
        closed,
      });
      continue;
    }

    const headingMatch = HEADING_PATTERN.exec(trimmed);
    if (headingMatch) {
      const hashes = headingMatch[1] ?? "#";
      const content = headingMatch[2] ?? "";
      const level = hashes.length === 1 ? 1 : hashes.length === 2 ? 2 : 3;
      const id = nextId("h");
      blocks.push({
        kind: "heading",
        id,
        level,
        segments: parseInlineSegments(content, id),
      });
      lineIndex += 1;
      continue;
    }

    const unorderedMatch = UNORDERED_ITEM_PATTERN.exec(trimmed);
    const orderedMatch = ORDERED_ITEM_PATTERN.exec(trimmed);
    if (unorderedMatch || orderedMatch) {
      const ordered = Boolean(orderedMatch);
      const pattern = ordered ? ORDERED_ITEM_PATTERN : UNORDERED_ITEM_PATTERN;
      const id = nextId(ordered ? "ol" : "ul");
      const items: ListItemBlock[] = [];
      let itemIndex = 0;

      while (lineIndex < lines.length) {
        const candidate = (lines[lineIndex] ?? "").trim();
        const itemMatch = pattern.exec(candidate);
        if (!itemMatch) break;
        const itemId = `${id}:i${itemIndex}`;
        itemIndex += 1;
        items.push({
          id: itemId,
          segments: parseInlineSegments(itemMatch[1] ?? "", itemId),
        });
        lineIndex += 1;
      }

      blocks.push({ kind: "list", id, ordered, items });
      continue;
    }

    const paragraphLines: string[] = [];
    while (lineIndex < lines.length) {
      const candidate = lines[lineIndex] ?? "";
      const candidateTrimmed = candidate.trim();
      if (
        candidateTrimmed.length === 0 ||
        FENCE_OPEN_PATTERN.test(candidateTrimmed) ||
        HEADING_PATTERN.test(candidateTrimmed) ||
        UNORDERED_ITEM_PATTERN.test(candidateTrimmed) ||
        ORDERED_ITEM_PATTERN.test(candidateTrimmed)
      ) {
        break;
      }
      paragraphLines.push(candidate);
      lineIndex += 1;
    }
    const id = nextId("p");
    blocks.push({
      kind: "paragraph",
      id,
      segments: parseInlineSegments(paragraphLines.join("\n"), id),
    });
  }

  return blocks;
}
