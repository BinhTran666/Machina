import { defineFixture } from "../../component-fixtures/define-fixture";
import { FormattedMessageContent } from "./FormattedMessageContent";

const RICH_MARKDOWN_TEXT = [
  "# Worktree review summary",
  "",
  "Checked `session-identity.ts` and **confirmed** canonical tuple keys prevent collisions.",
  "",
  "## Follow-up items",
  "",
  "- Preserve scroll offset when the user scrolls up during streaming.",
  "- Keep `ToolExecutionCard` collapsed by default for long outputs.",
  "- Verify narrow 320px transcript layout before handoff.",
  "",
  "1. Run focused unit tests for `markdown-blocks.ts`.",
  "2. Inspect headless fixture captures in dark, light, and high-contrast themes.",
  "",
  "```ts",
  'export const VERY_LONG_CONFIGURATION_LINE = "apps/desktop/src/features/chat/FormattedMessageContent.tsx::renderLongHorizontalCodeBlockWithoutOverflowingTheViewportContainer";',
  "export function formatKey(worktreeId: string, sessionId: string): string {",
  "  return JSON.stringify([worktreeId, sessionId]);",
  "}",
  "```",
].join("\n");

const NARROW_CODE_TEXT = [
  "Long commands stay scrollable inside the code block:",
  "",
  "```sh",
  "cargo test --workspace --all-targets --manifest-path C:/Users/example/workspaces/Machina/Cargo.toml -- --nocapture --test-threads=1",
  "```",
].join("\n");

const UNCLOSED_FENCE_TEXT = [
  "Drafting the transcript reducer update now:",
  "",
  "```ts",
  "export function shouldFollowBottom(scrollHeight: number, scrollTop: number, clientHeight: number): boolean {",
  "  const distanceFromBottom = scrollHeight - scrollTop - clientHeight;",
  "  return distanceFromBottom <= 36;",
].join("\n");

const RAW_HTML_TEXT = [
  "## Untrusted tool response",
  "",
  "Literal script tag: <script>alert(1)</script>",
  'Literal image tag: <img src=x onerror="alert(2)">',
  "Inline code with markup: `<b>not bold HTML</b>`",
  "",
  "```html",
  "<script>alert(1)</script>",
  '<img src=x onerror="alert(2)">',
  "```",
].join("\n");

export const richMarkdownAndLongCode = defineFixture({
  width: 640,
  render: () => (
    <div className="chat-canvas-surface min-w-0 rounded-md border border-line-subtle p-4">
      <FormattedMessageContent text={RICH_MARKDOWN_TEXT} keyPrefix="fx-rich" />
    </div>
  ),
});

export const narrowCodeScroll = defineFixture({
  width: 320,
  render: () => (
    <div className="chat-canvas-surface min-w-0 rounded-md border border-line-subtle p-3">
      <FormattedMessageContent text={NARROW_CODE_TEXT} keyPrefix="fx-narrow" />
    </div>
  ),
});

export const unclosedStreamingFence = defineFixture({
  width: 520,
  render: () => (
    <div className="chat-canvas-surface min-w-0 rounded-md border border-line-subtle p-4">
      <FormattedMessageContent text={UNCLOSED_FENCE_TEXT} keyPrefix="fx-stream" />
    </div>
  ),
});

export const rawHtmlAsLiteralText = defineFixture({
  width: 520,
  render: () => (
    <div className="chat-canvas-surface min-w-0 rounded-md border border-line-subtle p-4">
      <FormattedMessageContent text={RAW_HTML_TEXT} keyPrefix="fx-html" />
    </div>
  ),
});

const LINKS_AND_HOSTILE_MARKUP_TEXT = [
  "## Link policy and untrusted content",
  "",
  "Safe external link: [Machina docs](https://example.com/docs/transcript).",
  "",
  "Blocked links: [Run script](javascript:alert(1)), [Data URI](data:text/html,<script>alert(1)</script>), and [Local file](file:///etc/passwd).",
  "",
  "Blocked image: ![Remote tracker](https://evil.example/pixel.png).",
  "",
  'Literal raw markup: <script>alert(1)</script> <img src=x onerror="alert(2)"> <iframe srcdoc="<p>x</p>"></iframe>',
  "",
  "- Subsequent clean bullet stays visible after hostile input.",
].join("\n");

export const linksAndHostileMarkup = defineFixture({
  width: 560,
  render: () => (
    <div className="chat-canvas-surface min-w-0 rounded-md border border-line-subtle p-4">
      <FormattedMessageContent text={LINKS_AND_HOSTILE_MARKUP_TEXT} keyPrefix="fx-links" />
    </div>
  ),
});
