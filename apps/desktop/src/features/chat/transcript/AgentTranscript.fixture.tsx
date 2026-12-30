import { defineFixture } from "../../../component-fixtures/define-fixture";
import type { TurnUpdate } from "../../../bindings/bindings";
import type { ChatView } from "../session-contract";
import { AgentTranscript } from "./AgentTranscript";
import {
  fixtureTurn,
  fixtureUpdate,
  FULL_CAPABILITIES,
  LONG_OUTPUT_TEXT,
  MINIMAL_CAPABILITIES,
  MINIMAL_SCOPE,
  noopReply,
  REPLACED_SCOPE,
  RICH_SCOPE,
  RICH_TURN_ATTACHMENTS,
  RICH_VIEW,
  SAMPLE_DIFF_PATCH,
  SAMPLE_PERMISSION_REQUEST,
} from "./transcript-samples.fixture";

const MINIMAL_VIEW: ChatView = (() => {
  const t1 = fixtureTurn(MINIMAL_SCOPE, "t1", "s1");
  return {
    scope: MINIMAL_SCOPE,
    capabilities: MINIMAL_CAPABILITIES,
    model: null,
    draft: "",
    pending: null,
    error: null,
    onReply: noopReply,
    turns: [
      {
        turn: t1,
        prompt: "Hello",
        updates: [
          fixtureUpdate(MINIMAL_SCOPE, t1, {
            kind: "text",
            delta: "Hello back from minimal peer.",
          }),
          fixtureUpdate(MINIMAL_SCOPE, t1, { kind: "completed", reason: "endTurn" }),
        ],
      },
    ],
  };
})();

const DENIED_AND_CANCELLED_VIEW: ChatView = (() => {
  const t1 = fixtureTurn(RICH_SCOPE, "t1", "s1");
  const t2 = fixtureTurn(RICH_SCOPE, "t2", "s2");
  const unknownRaw: unknown = { kind: "futureDiagram", payload: {} };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- fixture simulating unrecognized future runtime update
  const unknownUpdate = unknownRaw as TurnUpdate;
  return {
    scope: RICH_SCOPE,
    capabilities: FULL_CAPABILITIES,
    model: null,
    draft: "",
    pending: null,
    error: null,
    onReply: noopReply,
    turns: [
      {
        turn: t1,
        prompt: "Apply risky edit",
        updates: [
          fixtureUpdate(RICH_SCOPE, t1, {
            kind: "tool",
            toolCallId: "tc-deny",
            title: "Edit config",
            status: "denied",
            output: "Skipped after denial",
          }),
          fixtureUpdate(RICH_SCOPE, t1, {
            kind: "permissionRequested",
            requestId: "r-deny",
            toolCallId: "tc-deny",
            action: "Edit file",
            target: "config.toml",
          }),
          fixtureUpdate(RICH_SCOPE, t1, {
            kind: "permissionResolved",
            requestId: "r-deny",
            decision: "deny",
          }),
          fixtureUpdate(RICH_SCOPE, t1, {
            kind: "text",
            delta: "Edit denied; file left unchanged.",
          }),
          fixtureUpdate(RICH_SCOPE, t1, { kind: "completed", reason: "endTurn" }),
        ],
      },
      {
        turn: t2,
        prompt: "Stream long report",
        updates: [
          fixtureUpdate(RICH_SCOPE, t2, { kind: "text", delta: "Partial output before stop." }),
          unknownUpdate,
          fixtureUpdate(RICH_SCOPE, t2, { kind: "failed", error: "interrupted" }),
          fixtureUpdate(RICH_SCOPE, t2, { kind: "completed", reason: "cancelled" }),
        ],
      },
    ],
  };
})();

const DISCONNECTED_VIEW: ChatView = {
  ...RICH_VIEW,
  error: "interrupted",
  pending: SAMPLE_PERMISSION_REQUEST,
};

const RESTORED_VIEW: ChatView = (() => {
  const t1 = fixtureTurn(REPLACED_SCOPE, "t1", "s1");
  return {
    scope: REPLACED_SCOPE,
    capabilities: FULL_CAPABILITIES,
    model: null,
    draft: "",
    pending: null,
    error: null,
    onReply: noopReply,
    turns: [
      {
        turn: t1,
        prompt: "Previous session before reload",
        updates: [
          fixtureUpdate(REPLACED_SCOPE, t1, {
            kind: "permissionRequested",
            requestId: "r-restored-1",
            toolCallId: "tc-1",
            action: "Run command",
            target: "cargo test",
          }),
          fixtureUpdate(REPLACED_SCOPE, t1, {
            kind: "permissionResolved",
            requestId: "r-restored-1",
            decision: "allowOnce",
          }),
          fixtureUpdate(REPLACED_SCOPE, t1, {
            kind: "permissionRequested",
            requestId: "r-expired-2",
            toolCallId: "tc-2",
            action: "Edit file",
            target: "old.txt",
          }),
          fixtureUpdate(REPLACED_SCOPE, t1, {
            kind: "inputRequested",
            requestId: "r-expired-input",
            prompt: "Confirm target branch?",
            choices: ["main", "dev"],
          }),
          fixtureUpdate(REPLACED_SCOPE, t1, {
            kind: "text",
            delta: "Reloaded receipts stay strictly read-only.",
          }),
          fixtureUpdate(REPLACED_SCOPE, t1, { kind: "completed", reason: "endTurn" }),
        ],
      },
    ],
  };
})();

const HOSTILE_VIEW: ChatView = (() => {
  const t1 = fixtureTurn(RICH_SCOPE, "t1", "s1");
  const t2 = fixtureTurn(RICH_SCOPE, "t2", "s2");
  return {
    scope: RICH_SCOPE,
    capabilities: FULL_CAPABILITIES,
    model: null,
    draft: "",
    pending: null,
    error: null,
    onReply: noopReply,
    turns: [
      {
        turn: t1,
        prompt: "Render untrusted peer output",
        updates: [
          fixtureUpdate(RICH_SCOPE, t1, {
            kind: "text",
            delta: [
              "Unsafe links: [Bad JS](javascript:alert(1)) [Data](data:text/html,<script>alert(1)</script>) [File](file:///etc/passwd) [Obf](JaVaScRiPt:alert(2)).",
              "",
              "Blocked image: ![Tracker](https://evil.example/p.png).",
              "",
              "Safe link: [Docs](https://example.com/docs).",
              "",
              '<script data-hostile="1">window.__xss=1</script> <img src=x onerror="window.__xss=2"> <iframe srcdoc="x"></iframe>',
            ].join("\n"),
          }),
          fixtureUpdate(RICH_SCOPE, t1, { kind: "completed", reason: "endTurn" }),
        ],
      },
      {
        turn: t2,
        prompt: "Follow-up message",
        updates: [
          fixtureUpdate(RICH_SCOPE, t2, {
            kind: "text",
            delta: "Subsequent clean message remains fully visible.",
          }),
          fixtureUpdate(RICH_SCOPE, t2, { kind: "completed", reason: "endTurn" }),
        ],
      },
    ],
  };
})();

const NARROW_VIEW: ChatView = (() => {
  const t1 = fixtureTurn(RICH_SCOPE, "t1", "s1");
  return {
    scope: RICH_SCOPE,
    capabilities: FULL_CAPABILITIES,
    model: null,
    draft: "",
    pending: SAMPLE_PERMISSION_REQUEST,
    error: null,
    onReply: noopReply,
    turns: [
      {
        turn: t1,
        prompt: "Inspect narrow 320px transcript layout",
        updates: [
          fixtureUpdate(RICH_SCOPE, t1, {
            kind: "tool",
            toolCallId: "tc-narrow",
            title: "Run check",
            status: "completed",
            output: LONG_OUTPUT_TEXT,
          }),
          fixtureUpdate(RICH_SCOPE, t1, {
            kind: "diff",
            toolCallId: "tc-narrow",
            path: "apps/desktop/src/note.ts",
            patch: SAMPLE_DIFF_PATCH,
          }),
          fixtureUpdate(RICH_SCOPE, t1, {
            kind: "text",
            delta:
              "Long code stays contained:\n\n```sh\ncargo test --workspace --manifest-path C:/Users/example/Machina/Cargo.toml -- --nocapture\n```",
          }),
        ],
      },
    ],
  };
})();

const LONG_SCROLL_VIEW: ChatView = (() => {
  const turns = Array.from({ length: 6 }, (_, i) => {
    const t = fixtureTurn(RICH_SCOPE, `long-${i + 1}`, `s-${i + 1}`);
    return {
      turn: t,
      prompt: `Step ${i + 1}: check scroll preservation.`,
      updates: [
        fixtureUpdate(RICH_SCOPE, t, {
          kind: "text",
          delta: `Section ${i + 1} stays readable while scrolled above the bottom threshold.`,
        }),
        ...(i === 5
          ? [
              fixtureUpdate(RICH_SCOPE, t, {
                kind: "tool",
                toolCallId: "tc-long-scroll",
                title: "Run check",
                status: "completed",
                output: LONG_OUTPUT_TEXT,
              }),
            ]
          : []),
        fixtureUpdate(RICH_SCOPE, t, { kind: "completed", reason: "endTurn" }),
      ],
    };
  });
  return {
    scope: RICH_SCOPE,
    capabilities: FULL_CAPABILITIES,
    model: null,
    draft: "",
    pending: null,
    error: null,
    onReply: noopReply,
    turns,
  };
})();

export const richConversation = defineFixture({
  width: 640,
  render: () => (
    <div className="flex flex-col overflow-hidden rounded-md border border-line-subtle">
      <AgentTranscript view={RICH_VIEW} turnAttachments={RICH_TURN_ATTACHMENTS} />
    </div>
  ),
});

export const minimalPeer = defineFixture({
  width: 640,
  render: () => (
    <div className="flex flex-col overflow-hidden rounded-md border border-line-subtle">
      <AgentTranscript view={MINIMAL_VIEW} />
    </div>
  ),
});

export const deniedAndCancelled = defineFixture({
  width: 640,
  render: () => (
    <div className="flex flex-col overflow-hidden rounded-md border border-line-subtle">
      <AgentTranscript view={DENIED_AND_CANCELLED_VIEW} />
    </div>
  ),
});

export const disconnectedState = defineFixture({
  width: 640,
  render: () => (
    <div className="flex flex-col overflow-hidden rounded-md border border-line-subtle">
      <AgentTranscript view={DISCONNECTED_VIEW} turnAttachments={RICH_TURN_ATTACHMENTS} />
    </div>
  ),
});

export const restoredHistory = defineFixture({
  width: 640,
  render: () => (
    <div className="flex flex-col overflow-hidden rounded-md border border-line-subtle">
      <AgentTranscript view={RESTORED_VIEW} />
    </div>
  ),
});

export const hostileContent = defineFixture({
  width: 640,
  render: () => (
    <div className="flex flex-col overflow-hidden rounded-md border border-line-subtle">
      <AgentTranscript view={HOSTILE_VIEW} />
    </div>
  ),
});

export const narrow320Compact = defineFixture({
  width: 320,
  render: () => (
    <div className="flex flex-col overflow-hidden rounded-md border border-line-subtle">
      <AgentTranscript view={NARROW_VIEW} density="compact" />
    </div>
  ),
});

export const longOutputAndScroll = defineFixture({
  width: 640,
  render: () => (
    <div className="flex h-[420px] flex-col overflow-hidden rounded-md border border-line-subtle">
      <AgentTranscript view={LONG_SCROLL_VIEW} />
    </div>
  ),
  interact: (frame) => {
    const viewport = frame.querySelector<HTMLElement>("[data-transcript-viewport]");
    if (!viewport) return;
    viewport.scrollTop = 0;
    viewport.dispatchEvent(new Event("scroll"));
  },
});
