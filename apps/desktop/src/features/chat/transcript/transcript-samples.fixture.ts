import type {
  AttachmentId,
  Capabilities,
  SessionScope,
  ToolCallId,
  TurnRef,
  TurnUpdate,
} from "../../../bindings/bindings";
import { capabilities, decodeSessionScope, id } from "../session-codec";
import type { ChatReply, ChatView } from "../session-contract";
import { decodeEventFrame } from "../session-frames";
import { parseDiffPatch } from "./diff-patch";
import type { InputFieldSpec } from "./input-form";
import {
  type ProjectedToolCall,
  toTurnKey,
  type TranscriptAttachment,
} from "./transcript-projection";

export const noopReply = (_reply: ChatReply): void => {};

export const FULL_CAPABILITIES: Capabilities = capabilities({
  resume: true,
  queue: true,
  steer: true,
  permissions: true,
  input: true,
  attachments: true,
  mcp: true,
  modelSelection: true,
  effort: true,
  plans: true,
  context: true,
  childWork: true,
});

export const MINIMAL_CAPABILITIES: Capabilities = capabilities({});

export const RICH_SCOPE: SessionScope = decodeSessionScope({
  host: { kind: "wsl", distro: "Ubuntu" },
  worktreeId: "Oak/a",
  providerId: "sample",
  profileId: 7,
  sessionId: "main",
  attemptId: "a1",
});

export const REPLACED_SCOPE: SessionScope = decodeSessionScope({
  ...RICH_SCOPE,
  attemptId: "a2",
});

export const MINIMAL_SCOPE: SessionScope = decodeSessionScope({
  host: { kind: "windows" },
  worktreeId: "Oak/a",
  providerId: "fifth",
  profileId: 1,
  sessionId: "main",
  attemptId: "a1",
});

export function fixtureTurn(scope: SessionScope, turnId: string, submissionId: string): TurnRef {
  const frame = decodeEventFrame({
    protocolVersion: 1,
    scope,
    sequence: 1,
    event: {
      kind: "turn",
      turn: { turnId, submissionId },
      update: { kind: "text", delta: "" },
    },
  });
  if (frame.event.kind !== "turn") throw new Error("Expected turn frame");
  return frame.event.turn;
}

export function fixtureUpdate(scope: SessionScope, turn: TurnRef, raw: unknown): TurnUpdate {
  const frame = decodeEventFrame({
    protocolVersion: 1,
    scope,
    sequence: 1,
    event: { kind: "turn", turn, update: raw },
  });
  if (frame.event.kind !== "turn") throw new Error("Expected turn frame");
  return frame.event.update;
}

export function fixtureAttachment(
  rawId: string,
  label: string,
  sizeLabel: string,
): TranscriptAttachment {
  return { id: id<AttachmentId>(rawId), label, kind: "file", sizeLabel };
}

export function fixtureToolId(rawId: string): ToolCallId {
  return id<ToolCallId>(rawId);
}

export const SAMPLE_DIFF_PATCH = [
  "diff --git a/apps/desktop/src/note.ts b/apps/desktop/src/note.ts",
  "index 1111111..2222222 100644",
  "--- a/apps/desktop/src/note.ts",
  "+++ b/apps/desktop/src/note.ts",
  "@@ -1,4 +1,5 @@",
  " export function greet(name: string): string {",
  '-  return "hi " + name;',
  "+  const clean = name.trim();",
  "+  return `hello ${clean}`;",
  " }",
].join("\n");

export const LONG_OUTPUT_TEXT = Array.from(
  { length: 28 },
  (_, i) =>
    `line ${String(i + 1).padStart(2, "0")}: [check] verified scope Oak/a with horizontal detail token=long_segment_without_spaces_${String(i + 1).repeat(6)}`,
).join("\n");

export const LONG_PARSED_DIFF = parseDiffPatch(
  fixtureToolId("tool-diff-1"),
  "apps/desktop/src/features/chat/transcript/really/nested/module/path/example-config.ts",
  [
    "--- a/apps/desktop/src/features/chat/transcript/really/nested/module/path/example-config.ts",
    "+++ b/apps/desktop/src/features/chat/transcript/really/nested/module/path/example-config.ts",
    "@@ -1,5 +1,6 @@",
    ' export const MODE = "strict";',
    '-export const OLD_ENDPOINT_IDENTIFIER = "wss://legacy-local-host.invalid/v1/session/events/stream/unbounded";',
    '+export const NEW_ENDPOINT_IDENTIFIER = "wss://verified-local-host.invalid/v2/session/events/stream/scoped";',
    '+export const MAX_RETRY_POLICY = "never-auto-replay-ambiguous-write";',
    " export const SAFE_SCHEMES = ['https:', 'http:', 'mailto:'] as const;",
  ].join("\n"),
  "fx-diff",
);

export const SAMPLE_PERMISSION_REQUEST = (() => {
  const turn = fixtureTurn(RICH_SCOPE, "t1", "s1");
  const request = fixtureUpdate(RICH_SCOPE, turn, {
    kind: "permissionRequested",
    requestId: "r-perm-1",
    toolCallId: "tool-edit-1",
    action: "Edit workspace file",
    target: "apps/desktop/src/features/chat/transcript/note.txt",
  });
  if (request.kind !== "permissionRequested") throw new Error("Expected permission request");
  return { turn, request };
})();

export const SAMPLE_INPUT_REQUEST = (() => {
  const turn = fixtureTurn(RICH_SCOPE, "t2", "s2");
  const request = fixtureUpdate(RICH_SCOPE, turn, {
    kind: "inputRequested",
    requestId: "r-input-1",
    prompt: "How should the patch be scoped?",
    choices: ["Short", "Long"],
  });
  if (request.kind !== "inputRequested") throw new Error("Expected input request");
  return { turn, request };
})();

export const MULTI_FIELD_SPEC: readonly InputFieldSpec[] = [
  {
    id: "scope",
    label: "Scope",
    kind: "choice",
    required: true,
    choices: ["Single file", "Entire feature"],
  },
  {
    id: "target",
    label: "Target path",
    kind: "text",
    required: true,
    placeholder: "e.g. note.txt",
  },
  {
    id: "reason",
    label: "Reason (optional)",
    kind: "text",
    required: false,
    placeholder: "e.g. keep changes minimal",
  },
];

export const RICH_TURN_ATTACHMENTS = {
  [toTurnKey(fixtureTurn(RICH_SCOPE, "t1", "s1"))]: [
    fixtureAttachment("att-note", "note.txt", "1.2 KB"),
    fixtureAttachment("att-log", "check-summary.log", "4.8 KB"),
  ],
};

export const RICH_VIEW: ChatView = (() => {
  const t1 = fixtureTurn(RICH_SCOPE, "t1", "s1");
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
        prompt: "Inspect note.ts, run both checks, and propose a minimal edit.",
        updates: [
          fixtureUpdate(RICH_SCOPE, t1, { kind: "delivery", state: "acknowledged" }),
          fixtureUpdate(RICH_SCOPE, t1, {
            kind: "plan",
            steps: [
              "Read note.ts and check summary",
              "Run parallel checks",
              "Propose minimal diff",
            ],
          }),
          fixtureUpdate(RICH_SCOPE, t1, {
            kind: "tool",
            toolCallId: "tc-1",
            title: "Run check",
            status: "pending",
            output: "",
          }),
          fixtureUpdate(RICH_SCOPE, t1, {
            kind: "tool",
            toolCallId: "tc-2",
            title: "Run check",
            status: "running",
            output: "lint: ok\n",
          }),
          fixtureUpdate(RICH_SCOPE, t1, {
            kind: "tool",
            toolCallId: "tc-2",
            title: "Run check",
            status: "completed",
            output: "lint: ok\ntypecheck: ok\n",
          }),
          fixtureUpdate(RICH_SCOPE, t1, {
            kind: "tool",
            toolCallId: "tc-1",
            title: "Run check",
            status: "completed",
            output: "unit: 10 passed\n",
          }),
          fixtureUpdate(RICH_SCOPE, t1, {
            kind: "diff",
            toolCallId: "tc-1",
            path: "apps/desktop/src/note.ts",
            patch: SAMPLE_DIFF_PATCH,
          }),
          fixtureUpdate(RICH_SCOPE, t1, {
            kind: "childWork",
            taskId: "child-1",
            title: "Verify edge cases",
            status: "completed",
          }),
          fixtureUpdate(RICH_SCOPE, t1, { kind: "context", used: 3200, limit: 16000 }),
          fixtureUpdate(RICH_SCOPE, t1, {
            kind: "permissionRequested",
            requestId: "r-old-1",
            toolCallId: "tc-1",
            action: "Edit file",
            target: "apps/desktop/src/note.ts",
          }),
          fixtureUpdate(RICH_SCOPE, t1, {
            kind: "permissionResolved",
            requestId: "r-old-1",
            decision: "allowOnce",
          }),
          fixtureUpdate(RICH_SCOPE, t1, {
            kind: "text",
            delta:
              'Updated `greet` to trim input cleanly. See [transcript notes](https://example.com/docs).\n\n```ts\nconst out = greet("  Ada  ");\n```',
          }),
          fixtureUpdate(RICH_SCOPE, t1, { kind: "completed", reason: "endTurn" }),
        ],
      },
    ],
  };
})();

export const SAMPLE_TOOL_CALL: ProjectedToolCall = {
  toolCallId: fixtureToolId("tc-sample"),
  title: "Run check",
  status: "completed",
  output: LONG_OUTPUT_TEXT,
  diffs: [LONG_PARSED_DIFF],
};
