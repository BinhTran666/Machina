import type { ToolCallId } from "../../../bindings/bindings";

export type DiffLineKind = "meta" | "hunk" | "add" | "del" | "context";

export type ParsedDiffLine = {
  readonly id: string;
  readonly kind: DiffLineKind;
  readonly oldLine: number | null;
  readonly newLine: number | null;
  readonly text: string;
};

export type ParsedDiff = {
  readonly toolCallId: ToolCallId;
  readonly path: string;
  readonly lines: readonly ParsedDiffLine[];
  readonly additions: number;
  readonly deletions: number;
};

export type DiffFileTotal = {
  readonly path: string;
  readonly additions: number;
  readonly deletions: number;
};

export type DiffFileSummary = {
  readonly fileCount: number;
  readonly additions: number;
  readonly deletions: number;
  readonly files: readonly DiffFileTotal[];
};

const HUNK_HEADER_PATTERN = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/;

function isHeaderMetaLine(line: string): boolean {
  return (
    line.startsWith("diff --git ") ||
    line.startsWith("index ") ||
    line.startsWith("--- ") ||
    line.startsWith("+++ ") ||
    line.startsWith("new file mode ") ||
    line.startsWith("deleted file mode ") ||
    line.startsWith("similarity index ") ||
    line.startsWith("rename from ") ||
    line.startsWith("rename to ")
  );
}

/**
 * Parses a unified or minimal patch string into structured diff lines with
 * accurate old/new line numbers and addition/deletion counts.
 */
export function parseDiffPatch(
  toolCallId: ToolCallId,
  path: string,
  patch: string,
  keyPrefix: string,
): ParsedDiff {
  if (patch.length === 0) {
    return { toolCallId, path, lines: [], additions: 0, deletions: 0 };
  }

  const normalized = patch.replaceAll("\r\n", "\n");
  const rawLines = normalized.endsWith("\n")
    ? normalized.slice(0, -1).split("\n")
    : normalized.split("\n");
  const lines: ParsedDiffLine[] = [];
  const occurrences = new Map<string, number>();

  const nextLineId = (kind: DiffLineKind, oldLine: number | null, newLine: number | null) => {
    const signature = `${kind}:${oldLine ?? "n"}:${newLine ?? "n"}`;
    const count = (occurrences.get(signature) ?? 0) + 1;
    occurrences.set(signature, count);
    return `${keyPrefix}:${signature}:${count}`;
  };

  let inHunk = false;
  let inBody = false;
  let oldCursor = 1;
  let newCursor = 1;
  let additions = 0;
  let deletions = 0;

  for (const rawLine of rawLines) {
    if (rawLine.startsWith("\\ No newline")) {
      lines.push({
        id: nextLineId("meta", null, null),
        kind: "meta",
        oldLine: null,
        newLine: null,
        text: rawLine,
      });
      continue;
    }

    const hunkMatch = HUNK_HEADER_PATTERN.exec(rawLine);
    if (hunkMatch) {
      inHunk = true;
      inBody = true;
      oldCursor = Number.parseInt(hunkMatch[1] ?? "1", 10);
      newCursor = Number.parseInt(hunkMatch[2] ?? "1", 10);
      lines.push({
        id: nextLineId("hunk", oldCursor, newCursor),
        kind: "hunk",
        oldLine: null,
        newLine: null,
        text: rawLine,
      });
      continue;
    }

    if (!inHunk && !inBody && isHeaderMetaLine(rawLine)) {
      lines.push({
        id: nextLineId("meta", null, null),
        kind: "meta",
        oldLine: null,
        newLine: null,
        text: rawLine,
      });
      continue;
    }

    if (rawLine.startsWith("+")) {
      inBody = true;
      const lineNo = newCursor;
      newCursor += 1;
      additions += 1;
      lines.push({
        id: nextLineId("add", null, lineNo),
        kind: "add",
        oldLine: null,
        newLine: lineNo,
        text: rawLine,
      });
      continue;
    }

    if (rawLine.startsWith("-")) {
      inBody = true;
      const lineNo = oldCursor;
      oldCursor += 1;
      deletions += 1;
      lines.push({
        id: nextLineId("del", lineNo, null),
        kind: "del",
        oldLine: lineNo,
        newLine: null,
        text: rawLine,
      });
      continue;
    }

    if (rawLine.length === 0 && !inHunk) {
      continue;
    }

    inBody = true;

    const prevOld = oldCursor;
    const prevNew = newCursor;
    oldCursor += 1;
    newCursor += 1;
    lines.push({
      id: nextLineId("context", prevOld, prevNew),
      kind: "context",
      oldLine: prevOld,
      newLine: prevNew,
      text: rawLine,
    });
  }

  return { toolCallId, path, lines, additions, deletions };
}

/**
 * Aggregates unique file diff totals using the latest patch recorded per path.
 */
export function summarizeDiffFiles(diffs: readonly ParsedDiff[]): DiffFileSummary | null {
  if (diffs.length === 0) return null;
  const byPath = new Map<string, DiffFileTotal>();
  for (const diff of diffs) {
    byPath.set(diff.path, {
      path: diff.path,
      additions: diff.additions,
      deletions: diff.deletions,
    });
  }
  const files = Array.from(byPath.values());
  let additions = 0;
  let deletions = 0;
  for (const file of files) {
    additions += file.additions;
    deletions += file.deletions;
  }
  return {
    fileCount: files.length,
    additions,
    deletions,
    files,
  };
}
