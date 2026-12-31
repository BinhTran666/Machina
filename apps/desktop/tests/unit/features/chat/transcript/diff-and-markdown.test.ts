import { describe, expect, it } from "vitest";
import type { ToolCallId } from "../../../../../src/bindings/bindings";
import { parseMarkdownBlocks } from "../../../../../src/features/chat/markdown-blocks";
import type {
  InlineSegment,
  MarkdownBlock,
} from "../../../../../src/features/chat/markdown-blocks";
import { id } from "../../../../../src/features/chat/session-codec";
import {
  parseDiffPatch,
  summarizeDiffFiles,
} from "../../../../../src/features/chat/transcript/diff-patch";
import {
  stripBidiControls,
  validateSafeLinkUrl,
} from "../../../../../src/features/chat/transcript/safe-links";

const TOOL_1 = id<ToolCallId>("tool-1");
const TOOL_2 = id<ToolCallId>("tool-2");

function getParagraphSegments(
  blocks: readonly MarkdownBlock[],
  index = 0,
): readonly InlineSegment[] {
  const block = blocks[index];
  if (block?.kind !== "paragraph") {
    throw new Error(`Expected paragraph at index ${index}, received ${block?.kind}`);
  }
  return block.segments;
}

describe("diff-patch parser and summary", () => {
  it("parses simple patches without hunk headers into accurate counts and line numbers", () => {
    const parsed = parseDiffPatch(TOOL_1, "note.txt", "-before\n+after", "d1");
    expect(parsed.additions).toBe(1);
    expect(parsed.deletions).toBe(1);
    expect(parsed.lines.map((line) => [line.kind, line.oldLine, line.newLine, line.text])).toEqual([
      ["del", 1, null, "-before"],
      ["add", null, 1, "+after"],
    ]);
  });

  it("parses full unified diffs keeping meta headers excluded from counts", () => {
    const patch = [
      "diff --git a/src/app.ts b/src/app.ts",
      "index 1111111..2222222 100644",
      "--- a/src/app.ts",
      "+++ b/src/app.ts",
      "@@ -10,3 +10,4 @@ function greet() {",
      " const a = 1;",
      "-const b = 2;",
      "+const b = 3;",
      "+const c = 4;",
      "\\ No newline at end of file",
    ].join("\n");

    const parsed = parseDiffPatch(TOOL_1, "src/app.ts", patch, "d2");
    expect(parsed.additions).toBe(2);
    expect(parsed.deletions).toBe(1);
    expect(parsed.lines.filter((line) => line.kind === "meta")).toHaveLength(5);
    expect(parsed.lines.filter((line) => line.kind === "hunk")).toHaveLength(1);

    const bodyLines = parsed.lines.filter((line) => line.kind !== "meta" && line.kind !== "hunk");
    expect(bodyLines.map((line) => [line.kind, line.oldLine, line.newLine])).toEqual([
      ["context", 10, 10],
      ["del", 11, null],
      ["add", null, 11],
      ["add", null, 12],
    ]);
  });

  it("summarizes multi-file diff totals across unique paths", () => {
    const first = parseDiffPatch(TOOL_1, "a.ts", "-old\n+new\n+more", "f1");
    const second = parseDiffPatch(TOOL_2, "b.ts", "-gone\n-removed", "f2");
    const firstUpdated = parseDiffPatch(TOOL_1, "a.ts", "-old\n+final", "f3");

    expect(summarizeDiffFiles([])).toBeNull();
    expect(summarizeDiffFiles([first, second])).toEqual({
      fileCount: 2,
      additions: 2,
      deletions: 3,
      files: [
        { path: "a.ts", additions: 2, deletions: 1 },
        { path: "b.ts", additions: 0, deletions: 2 },
      ],
    });
    expect(summarizeDiffFiles([first, second, firstUpdated])).toEqual({
      fileCount: 2,
      additions: 1,
      deletions: 3,
      files: [
        { path: "a.ts", additions: 1, deletions: 1 },
        { path: "b.ts", additions: 0, deletions: 2 },
      ],
    });
  });

  it("treats header-like lines inside a minimal patch body as edits matching unified hunk counts", () => {
    const minimal = parseDiffPatch(TOOL_1, "script.sh", "-before\n--- old comment\n+after", "m1");
    const unified = parseDiffPatch(
      TOOL_1,
      "script.sh",
      "@@ -1,2 +1,1 @@\n-before\n--- old comment\n+after",
      "u1",
    );
    expect(minimal.additions).toBe(1);
    expect(minimal.deletions).toBe(2);
    expect(unified.additions).toBe(1);
    expect(unified.deletions).toBe(2);
    expect(minimal.lines.map((line) => [line.kind, line.oldLine, line.newLine, line.text])).toEqual(
      [
        ["del", 1, null, "-before"],
        ["del", 2, null, "--- old comment"],
        ["add", null, 1, "+after"],
      ],
    );
  });

  it("discards a trailing final-newline split artifact while preserving space-prefixed blank context lines", () => {
    const withoutNewline = parseDiffPatch(TOOL_1, "a.ts", "@@ -1 +1 @@\n-before\n+after", "n1");
    const withNewline = parseDiffPatch(TOOL_1, "a.ts", "@@ -1 +1 @@\n-before\n+after\n", "n2");
    expect(withNewline.lines.map((l) => [l.kind, l.oldLine, l.newLine, l.text])).toEqual(
      withoutNewline.lines.map((l) => [l.kind, l.oldLine, l.newLine, l.text]),
    );

    const blankContext = parseDiffPatch(
      TOOL_1,
      "a.ts",
      "@@ -1,2 +1,2 @@\n-before\n \n+after\n",
      "n3",
    );
    expect(blankContext.lines.map((l) => [l.kind, l.oldLine, l.newLine, l.text])).toEqual([
      ["hunk", null, null, "@@ -1,2 +1,2 @@"],
      ["del", 1, null, "-before"],
      ["context", 2, 1, " "],
      ["add", null, 2, "+after"],
    ]);
  });
});

describe("safe-links and hostile markdown handling", () => {
  it("allows only https, http, and mailto URLs and rejects unsafe or obfuscated URLs", () => {
    expect(validateSafeLinkUrl("https://example.com/path?a=1#b")).toEqual({
      ok: true,
      href: "https://example.com/path?a=1#b",
    });
    expect(validateSafeLinkUrl("http://localhost:8080/health")).toEqual({
      ok: true,
      href: "http://localhost:8080/health",
    });
    expect(validateSafeLinkUrl("mailto:dev@example.com")).toEqual({
      ok: true,
      href: "mailto:dev@example.com",
    });

    const rejected = [
      [["java", "script:alert(1)"].join(""), "javascript"],
      [["JaVa", "ScRiPt:alert(1)"].join(""), "javascript"],
      ["java\tscript:alert(1)", "control"],
      ["java\u0000script:alert(1)", "control"],
      ["vbscript:msgbox(1)", "vbscript"],
      ["data:text/html,<script>alert(1)</script>", "data"],
      ["file:///etc/passwd", "file"],
      ["blob:https://example.com/id", "blob"],
      ["about:blank", "about"],
      ["//evil.example/x", "relative"],
      ["\u202ejavascript:alert(1)", "bidi"],
      ["   ", "empty"],
    ] as const;

    for (const [url, expectedScheme] of rejected) {
      const result = validateSafeLinkUrl(url);
      expect(result.ok, `Expected rejection for ${JSON.stringify(url)}`).toBe(false);
      if (!result.ok) {
        expect(result.rawScheme).toBe(expectedScheme);
      }
    }

    expect(stripBidiControls("safe\u202etext\u2066name\u2069")).toBe("safetextname");
  });

  it("parses safe links, blocks malicious links and images, preserves code spans, and keeps raw HTML literal without hiding later blocks", () => {
    const markdown = [
      "Visit [Docs](https://example.com/docs) or [Click](javascript:alert(1)) and ![tracker](https://evil.example/p.png).",
      "",
      "Also ![xss](javascript:alert(1)) and `[x](javascript:alert(1))` and [Wiki](https://en.wikipedia.org/wiki/Foo_(bar)).",
      "",
      '<script>alert(1)</script> <img src=x onerror=alert(1)> <a href="javascript:alert(1)">x</a> <iframe srcdoc="<p>hi</p>"></iframe>',
      "",
      "## Next clean heading",
      "",
      "- Unclosed [[[[brackets and [a](unclosed stay safe.",
      "- Final visible item.",
    ].join("\n");

    const blocks = parseMarkdownBlocks(markdown, "sec");
    const first = getParagraphSegments(blocks, 0);
    expect(
      first.some(
        (s) => s.kind === "link" && s.label === "Docs" && s.href === "https://example.com/docs",
      ),
    ).toBe(true);
    expect(
      first.some(
        (s) => s.kind === "blocked_link" && s.label === "Click" && s.rawScheme === "javascript",
      ),
    ).toBe(true);
    expect(
      first.some(
        (s) => s.kind === "blocked_link" && s.label === "tracker" && s.rawScheme === "image",
      ),
    ).toBe(true);

    const second = getParagraphSegments(blocks, 1);
    expect(
      second.some(
        (s) => s.kind === "blocked_link" && s.label === "xss" && s.rawScheme === "javascript",
      ),
    ).toBe(true);
    expect(second.some((s) => s.kind === "code" && s.text === "[x](javascript:alert(1))")).toBe(
      true,
    );
    expect(
      second.some((s) => s.kind === "link" && s.href === "https://en.wikipedia.org/wiki/Foo_(bar)"),
    ).toBe(true);

    const third = getParagraphSegments(blocks, 2);
    expect(third).toHaveLength(1);
    expect(third[0]?.kind).toBe("text");
    if (third[0]?.kind === "text") {
      expect(third[0].text).toContain("<script>alert(1)</script>");
      expect(third[0].text).toContain("<iframe srcdoc=");
    }

    expect(blocks[3]?.kind).toBe("heading");
    expect(blocks[4]?.kind).toBe("list");
    if (blocks[4]?.kind === "list") {
      expect(blocks[4].items).toHaveLength(2);
    }
  });

  it("keeps repeated unclosed link and image destinations bounded while parsing a trailing closed link", () => {
    const payloads = [
      `${"[a](".repeat(16_000)}[ok](https://example.com)`,
      `${"![a](".repeat(16_000)}[ok](https://example.com)`,
      `${"[a](<x".repeat(16_000)}[ok](<https://example.com>)`,
    ];
    for (const payload of payloads) {
      const started = performance.now();
      const blocks = parseMarkdownBlocks(payload, "bounded");
      const elapsedMs = performance.now() - started;
      expect(elapsedMs).toBeLessThan(500);
      const segments = getParagraphSegments(blocks, 0);
      expect(
        segments.some(
          (s) => s.kind === "link" && s.label === "ok" && s.href === "https://example.com/",
        ),
      ).toBe(true);
    }
  });
});
