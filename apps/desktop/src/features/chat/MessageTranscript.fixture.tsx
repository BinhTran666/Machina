import { defineFixture } from "../../component-fixtures/define-fixture";
import type { PermissionRequest, ToolCallRecord, TranscriptEntry } from "./conversation-types";
import { MessageTranscript } from "./MessageTranscript";
import type { ChatSessionRef } from "./session-identity";

const DEMO_SESSION: ChatSessionRef = { worktreeId: "agent-task-2", sessionId: "chat-preview" };

const READ_TOOL: ToolCallRecord = {
  id: "tool-read-1",
  turnId: "turn-1",
  name: "read_file",
  kind: "read",
  target: "apps/desktop/src/features/chat/session-identity.ts",
  summary: "Read session key helper",
  status: "completed",
  output: "export function toSessionKey(ref: ChatSessionRef): SessionKey",
  durationLabel: "18 ms",
  simulated: true,
};

function makeReceipt(
  requestId: string,
  turnId: string,
  action: string,
  target: string,
  status: "allowed" | "denied" | "dismissed",
  decidedAt: string,
): PermissionRequest {
  return {
    requestId,
    turnId,
    toolCallId: `tool-${requestId}`,
    session: DEMO_SESSION,
    action,
    target,
    rationale: `Simulated approval check for ${action.toLowerCase()}.`,
    simulated: true,
    resolution: { status, decidedAt },
  };
}

const POPULATED_ENTRIES: readonly TranscriptEntry[] = [
  {
    kind: "user_message",
    id: "msg-1",
    turnId: "turn-1",
    text: "Inspect session-identity.ts and explain how session isolation works.",
    timestamp: "2026-12-27T09:14:00.000Z",
  },
  {
    kind: "assistant_turn",
    id: "asst-1",
    turnId: "turn-1",
    text: [
      "## Session isolation",
      "",
      "Keys encode `[worktreeId, sessionId]` with `JSON.stringify` so casing and `/` separators cannot collide.",
      "",
      "- **Case sensitive:** `Oak` and `oak` remain distinct.",
      "- **Delimiter safe:** slashes inside identifiers stay escaped.",
      "",
      "```ts",
      'const key = toSessionKey({ worktreeId: "agent-task-2", sessionId: "chat-preview" });',
      "```",
    ].join("\n"),
    toolCalls: [READ_TOOL],
    permissionReceipts: [
      makeReceipt(
        "perm-1",
        "turn-1",
        "Run command",
        "pnpm test -- chat",
        "allowed",
        "2026-12-27T09:15:00.000Z",
      ),
    ],
    status: "completed",
    stopReason: "end_turn",
    timestamp: "2026-12-27T09:15:00.000Z",
    simulated: true,
  },
];

const STREAMING_ENTRIES: readonly TranscriptEntry[] = [
  {
    kind: "user_message",
    id: "msg-s1",
    turnId: "turn-s1",
    text: "Draft a scroll-follow handler for the transcript viewport.",
    timestamp: "10:21",
  },
  {
    kind: "assistant_turn",
    id: "asst-s1",
    turnId: "turn-s1",
    text: [
      "Keeping scroll position anchored when the reader scrolls up:",
      "",
      "```ts",
      "const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;",
      "const isFollowing = distanceFromBottom <= 36;",
    ].join("\n"),
    toolCalls: [
      {
        ...READ_TOOL,
        id: "tool-stream-1",
        turnId: "turn-s1",
        status: "running",
        durationLabel: undefined,
      },
    ],
    permissionReceipts: [],
    status: "streaming",
    timestamp: "10:21",
    simulated: true,
  },
];

const LONG_ENTRIES: readonly TranscriptEntry[] = Array.from({ length: 8 }, (_, index) => {
  const num = index + 1;
  const ts = `10:${String(10 + num).padStart(2, "0")}`;
  return [
    {
      kind: "user_message" as const,
      id: `long-u-${num}`,
      turnId: `long-t-${num}`,
      text: `Step ${num}: summarize the transcript layout constraint for section ${num}.`,
      timestamp: ts,
    },
    {
      kind: "assistant_turn" as const,
      id: `long-a-${num}`,
      turnId: `long-t-${num}`,
      text: `Section ${num} stays inside \`overflow-x-hidden\` with inset focus rings so scrolling above the 36px bottom threshold keeps the reader's position intact and exposes Jump to latest.`,
      toolCalls: [],
      permissionReceipts: [],
      status: "completed" as const,
      stopReason: "end_turn" as const,
      timestamp: ts,
      simulated: true as const,
    },
  ];
}).flat();

const CANCELLED_AND_DENIED_ENTRIES: readonly TranscriptEntry[] = [
  {
    kind: "user_message",
    id: "msg-c1",
    turnId: "turn-c1",
    text: "Update design tokens and run git status.",
    timestamp: "10:18",
  },
  {
    kind: "assistant_turn",
    id: "asst-c1",
    turnId: "turn-c1",
    text: "Stopped before editing `tokens.css` because permission was denied.",
    toolCalls: [],
    permissionReceipts: [
      makeReceipt(
        "perm-2",
        "turn-c1",
        "Edit file",
        "apps/desktop/src/design-system/tokens.css",
        "denied",
        "10:18",
      ),
    ],
    status: "failed",
    stopReason: "permission_denied",
    errorMessage: "Permission denied for Edit file on apps/desktop/src/design-system/tokens.css.",
    timestamp: "10:18",
    simulated: true,
  },
  {
    kind: "assistant_turn",
    id: "asst-c2",
    turnId: "turn-c2",
    text: "Partial response before the turn was cancelled.",
    toolCalls: [],
    permissionReceipts: [
      makeReceipt("perm-3", "turn-c2", "Run command", "git status --short", "dismissed", "10:19"),
    ],
    status: "cancelled",
    stopReason: "cancelled",
    timestamp: "10:19",
    simulated: true,
  },
];

export const emptyState = defineFixture({
  width: 640,
  render: () => (
    <div className="flex h-[420px] flex-col overflow-hidden rounded-md border border-line-subtle">
      <MessageTranscript session={DEMO_SESSION} entries={[]} phase={{ kind: "idle" }} />
    </div>
  ),
});

export const populatedConversation = defineFixture({
  width: 640,
  render: () => (
    <div className="flex flex-col overflow-hidden rounded-md border border-line-subtle">
      <MessageTranscript
        session={DEMO_SESSION}
        entries={POPULATED_ENTRIES}
        phase={{ kind: "completed", turnId: "turn-1" }}
        onQuoteText={() => {}}
      />
    </div>
  ),
});

export const streamingReply = defineFixture({
  width: 640,
  render: () => (
    <div className="flex flex-col overflow-hidden rounded-md border border-line-subtle">
      <MessageTranscript
        session={DEMO_SESSION}
        entries={STREAMING_ENTRIES}
        phase={{ kind: "streaming", turnId: "turn-s1" }}
      />
    </div>
  ),
});

export const longScrolledUpWithJump = defineFixture({
  width: 640,
  render: () => (
    <div className="flex h-[420px] flex-col overflow-hidden rounded-md border border-line-subtle">
      <MessageTranscript
        session={DEMO_SESSION}
        entries={LONG_ENTRIES}
        phase={{ kind: "streaming", turnId: "long-t-8" }}
      />
    </div>
  ),
  interact: (frame) => {
    const viewport = frame.querySelector<HTMLElement>("[data-chat-transcript-viewport]");
    if (!viewport) return;
    viewport.scrollTop = 0;
    viewport.dispatchEvent(new Event("scroll"));
  },
});

export const cancelledAndDenied = defineFixture({
  width: 640,
  render: () => (
    <div className="flex flex-col overflow-hidden rounded-md border border-line-subtle">
      <MessageTranscript
        session={DEMO_SESSION}
        entries={CANCELLED_AND_DENIED_ENTRIES}
        phase={{ kind: "cancelled", turnId: "turn-c2" }}
      />
    </div>
  ),
});

export const narrowTranscript320 = defineFixture({
  width: 320,
  render: () => (
    <div className="flex flex-col overflow-hidden rounded-md border border-line-subtle">
      <MessageTranscript
        session={DEMO_SESSION}
        entries={POPULATED_ENTRIES}
        phase={{ kind: "completed", turnId: "turn-1" }}
        density="compact"
        onQuoteText={() => {}}
      />
    </div>
  ),
});
