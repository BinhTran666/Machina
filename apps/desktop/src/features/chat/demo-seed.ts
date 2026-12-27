import { createEmptySessionState } from "./conversation-reducer";
import type { ConversationSessionState, TranscriptEntry } from "./conversation-types";
import { isSameSession } from "./session-identity";
import type { ChatSessionRef } from "./session-identity";

const OAK_MAIN: ChatSessionRef = { worktreeId: "oak", sessionId: "main" };
const OAK_REVIEW: ChatSessionRef = { worktreeId: "oak", sessionId: "review" };
const PINE_MAIN: ChatSessionRef = { worktreeId: "pine", sessionId: "main" };

export const DEMO_SESSIONS: readonly ChatSessionRef[] = [OAK_MAIN, OAK_REVIEW, PINE_MAIN];

function createOakReviewState(): ConversationSessionState {
  const entries: readonly TranscriptEntry[] = [
    {
      kind: "user_message",
      id: "seed_oak_rev_1:user",
      turnId: "seed_oak_rev_1",
      text: "Inspect how chat sessions are keyed and confirm worktree collisions are impossible.",
      timestamp: "2026-12-27T09:10:00.000Z",
    },
    {
      kind: "assistant_turn",
      id: "seed_oak_rev_1:assistant",
      turnId: "seed_oak_rev_1",
      timestamp: "2026-12-27T09:10:02.000Z",
      status: "completed",
      stopReason: "end_turn",
      simulated: true,
      permissionReceipts: [],
      toolCalls: [
        {
          id: "seed_tool_read_identity",
          turnId: "seed_oak_rev_1",
          name: "read_file",
          kind: "read",
          target: "apps/desktop/src/features/chat/session-identity.ts",
          summary: "Read session key encoding",
          status: "completed",
          durationLabel: "18 ms",
          output:
            "export function toSessionKey(ref: ChatSessionRef): SessionKey {\n  return JSON.stringify([ref.worktreeId, ref.sessionId]) as SessionKey;\n}",
          simulated: true,
        },
      ],
      text: [
        "## Session key audit",
        "",
        "Each conversation key encodes `[worktreeId, sessionId]` with `JSON.stringify` rather than delimiter joining:",
        "- `oak / main` and `pine / main` stay completely separate.",
        "- Case variations like `Oak / main` vs `oak / main` never merge.",
        "- Slash characters inside IDs (`a/b` + `c` vs `a` + `b/c`) serialize to distinct JSON arrays.",
      ].join("\n"),
    },
    {
      kind: "user_message",
      id: "seed_oak_rev_2:user",
      turnId: "seed_oak_rev_2",
      text: "Search the feature folder for any unsafe HTML rendering or delimiter-based keys.",
      timestamp: "2026-12-27T09:12:15.000Z",
    },
    {
      kind: "assistant_turn",
      id: "seed_oak_rev_2:assistant",
      turnId: "seed_oak_rev_2",
      timestamp: "2026-12-27T09:12:17.000Z",
      status: "completed",
      stopReason: "end_turn",
      simulated: true,
      permissionReceipts: [],
      toolCalls: [
        {
          id: "seed_tool_search_chat",
          turnId: "seed_oak_rev_2",
          name: "search_workspace",
          kind: "search",
          target: "apps/desktop/src/features/chat",
          summary: "Scanned for dangerouslySetInnerHTML and innerHTML",
          status: "completed",
          durationLabel: "34 ms",
          output:
            "0 matches for dangerouslySetInnerHTML\n0 matches for innerHTML\n0 matches for eval(",
          simulated: true,
        },
      ],
      text: [
        "### Safety check results",
        "",
        "No raw HTML sinks were found inside `features/chat`. The markdown parser emits structured nodes so markup such as `<script>` and `<img onerror>` renders as escaped text.",
        "",
        "1. **Block parsing** splits headings, lists, paragraphs, and fenced code blocks.",
        "2. **Inline parsing** recognizes only `code` spans and **bold** text.",
        "3. **Unclosed fences** stay rendered inside code blocks while streaming.",
      ].join("\n"),
    },
    {
      kind: "user_message",
      id: "seed_oak_rev_3:user",
      turnId: "seed_oak_rev_3",
      text: "Show a TypeScript snippet summarizing the invariant guard with a long diagnostic line for overflow checking.",
      timestamp: "2026-12-27T09:14:30.000Z",
    },
    {
      kind: "assistant_turn",
      id: "seed_oak_rev_3:assistant",
      turnId: "seed_oak_rev_3",
      timestamp: "2026-12-27T09:14:32.000Z",
      status: "completed",
      stopReason: "end_turn",
      simulated: true,
      toolCalls: [],
      permissionReceipts: [],
      text: [
        "Here is the guard pattern used before mutating any session transcript:",
        "",
        "```ts",
        "export function assertActiveTurn(phaseKind: string, incomingTurnId: string, activeTurnId: string, sealedTurnIds: readonly string[]): string {",
        '  const diagnosticMessage = "Rejected stale or out-of-order simulated agent event because the target turn is already sealed, cancelled, or belongs to a different worktree session";',
        '  if (sealedTurnIds.includes(incomingTurnId) || phaseKind !== "streaming" || incomingTurnId !== activeTurnId) return diagnosticMessage;',
        '  return "accepted";',
        "}",
        "```",
        "",
        "That long diagnostic string verifies horizontal scrolling stays contained inside the fenced code block without widening the message pane.",
      ].join("\n"),
    },
    {
      kind: "user_message",
      id: "seed_oak_rev_4:user",
      turnId: "seed_oak_rev_4",
      text: "Run the simulated unit checks after granting permission once.",
      timestamp: "2026-12-27T09:16:00.000Z",
    },
    {
      kind: "assistant_turn",
      id: "seed_oak_rev_4:assistant",
      turnId: "seed_oak_rev_4",
      timestamp: "2026-12-27T09:16:04.000Z",
      status: "completed",
      stopReason: "end_turn",
      simulated: true,
      toolCalls: [
        {
          id: "seed_tool_run_tests",
          turnId: "seed_oak_rev_4",
          name: "run_tests",
          kind: "command",
          target: "apps/desktop/src/features/chat/chat-state.test.mjs",
          summary: "Executed simulated chat state test suite",
          status: "completed",
          durationLabel: "142 ms",
          output:
            "$ node --test apps/desktop/src/features/chat/chat-state.test.mjs\n# tests 12\n# pass 12\n# fail 0",
          simulated: true,
        },
      ],
      permissionReceipts: [
        {
          requestId: "seed_perm_oak_rev_4",
          turnId: "seed_oak_rev_4",
          toolCallId: "seed_tool_run_tests",
          session: { worktreeId: OAK_REVIEW.worktreeId, sessionId: OAK_REVIEW.sessionId },
          action: "Run simulated chat test suite",
          target: "apps/desktop/src/features/chat/chat-state.test.mjs",
          rationale: "Confirm reducer isolation and stale-event rejection invariants.",
          commandPreview: "node --test apps/desktop/src/features/chat/chat-state.test.mjs",
          simulated: true,
          resolution: { status: "allowed", decidedAt: "2026-12-27T09:16:02.000Z" },
        },
      ],
      text: [
        "## Verification complete",
        "",
        "All **simulated** checks finished cleanly after the single-use approval:",
        "- Session keys remain isolated across worktrees and case variants.",
        "- Cancelled turns seal immediately and drop late agent chunks.",
        "- Known pre-send failures keep the draft editable without faking delivery.",
      ].join("\n"),
    },
  ];

  return {
    ...createEmptySessionState(OAK_REVIEW),
    entries,
    phase: { kind: "completed", turnId: "seed_oak_rev_4" },
    sealedTurnIds: ["seed_oak_rev_1", "seed_oak_rev_2", "seed_oak_rev_3", "seed_oak_rev_4"],
  };
}

function createPineMainState(): ConversationSessionState {
  const entries: readonly TranscriptEntry[] = [
    {
      kind: "user_message",
      id: "seed_pine_main_1:user",
      turnId: "seed_pine_main_1",
      text: "Confirm we are isolated inside pine / main before testing a multiline prompt.",
      timestamp: "2026-12-27T09:20:00.000Z",
    },
    {
      kind: "assistant_turn",
      id: "seed_pine_main_1:assistant",
      turnId: "seed_pine_main_1",
      timestamp: "2026-12-27T09:20:01.000Z",
      status: "completed",
      stopReason: "end_turn",
      simulated: true,
      toolCalls: [],
      permissionReceipts: [],
      text: "Ready in `pine / main`. Drafts, permissions, and queued events here stay isolated from `oak / main` and `oak / review`.",
    },
  ];

  return {
    ...createEmptySessionState(PINE_MAIN),
    entries,
    phase: { kind: "completed", turnId: "seed_pine_main_1" },
    sealedTurnIds: ["seed_pine_main_1"],
  };
}

export function createSeededSession(session: ChatSessionRef): ConversationSessionState {
  if (isSameSession(session, OAK_REVIEW)) return createOakReviewState();
  if (isSameSession(session, PINE_MAIN)) return createPineMainState();
  return createEmptySessionState(session);
}

export function createInitialDemoSessions(): readonly ConversationSessionState[] {
  return DEMO_SESSIONS.map(createSeededSession);
}
