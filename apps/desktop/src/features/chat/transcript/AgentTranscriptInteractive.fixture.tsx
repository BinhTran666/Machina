import { useRef, useState } from "react";
import type { SessionError, SessionScope, TurnUpdate } from "../../../bindings/bindings";
import { defineFixture } from "../../../component-fixtures/define-fixture";
import { Button } from "../../../design-system/primitives";
import { decodeSessionScope } from "../session-codec";
import type { ChatReply, ChatView } from "../session-contract";
import { AgentTranscript } from "./AgentTranscript";
import {
  fixtureTurn,
  fixtureUpdate,
  FULL_CAPABILITIES,
  MINIMAL_CAPABILITIES,
  MINIMAL_SCOPE,
  MULTI_FIELD_SPEC,
  REPLACED_SCOPE,
  RICH_SCOPE,
  SAMPLE_INPUT_REQUEST,
  SAMPLE_PERMISSION_REQUEST,
} from "./transcript-samples.fixture";

const INTERLEAVED_STEPS: readonly TurnUpdate[] = (() => {
  const t1 = fixtureTurn(RICH_SCOPE, "t1", "s1");
  const rows = [
    ["tc-1", "pending", ""],
    ["tc-2", "pending", ""],
    ["tc-1", "running", "tc1-part1\n"],
    ["tc-2", "running", "tc2-part1\n"],
    ["tc-2", "completed", "tc2-part1\ntc2-done\n"],
    ["tc-1", "completed", "tc1-part2\n"],
  ] as const;
  return rows.map(([toolCallId, status, output]) =>
    fixtureUpdate(RICH_SCOPE, t1, { kind: "tool", toolCallId, title: "Run check", status, output }),
  );
})();

const SESSION_B_SCOPE: SessionScope = decodeSessionScope({
  ...RICH_SCOPE,
  sessionId: "review",
});

function InterleavedHarness() {
  const [stepCount, setStepCount] = useState(0);
  const [chunks, setChunks] = useState(0);
  const [minimal, setMinimal] = useState(false);
  const [useSessionB, setUseSessionB] = useState(false);

  const scope = minimal ? MINIMAL_SCOPE : useSessionB ? SESSION_B_SCOPE : RICH_SCOPE;
  const t1 = fixtureTurn(scope, "t1", "s1");
  const t2 = fixtureTurn(scope, "t2", "s2");
  const chunkUpdates = Array.from({ length: chunks }, (_, i) =>
    fixtureUpdate(scope, t1, { kind: "text", delta: `Stream chunk ${i + 1}.\n\n` }),
  );
  const turn1Updates = useSessionB
    ? [
        fixtureUpdate(scope, t1, {
          kind: "tool",
          toolCallId: "tc-1",
          title: "Run check",
          status: "completed",
          output: "session-b-output\n",
        }),
        ...Array.from({ length: Math.max(chunks, 18) }, (_, i) =>
          fixtureUpdate(scope, t1, { kind: "text", delta: `Session B line ${i + 1}.\n\n` }),
        ),
      ]
    : [...INTERLEAVED_STEPS.slice(0, stepCount), ...chunkUpdates];
  const view: ChatView = {
    scope,
    capabilities: minimal ? MINIMAL_CAPABILITIES : FULL_CAPABILITIES,
    model: null,
    draft: "",
    pending: null,
    error: null,
    onReply: () => {},
    turns: minimal
      ? [
          {
            turn: t1,
            prompt: "Hello minimal peer",
            updates: [
              fixtureUpdate(scope, t1, { kind: "text", delta: "Minimal reply." }),
              fixtureUpdate(scope, t1, { kind: "completed", reason: "endTurn" }),
            ],
          },
        ]
      : [
          {
            turn: t1,
            prompt: useSessionB
              ? "Session B review turn"
              : "Run two identical-label checks out of order",
            updates: turn1Updates,
          },
          {
            turn: t2,
            prompt: "Separate turn check",
            updates: [
              fixtureUpdate(scope, t2, {
                kind: "tool",
                toolCallId: "tc-turn2",
                title: "Run check",
                status: "failed",
                output: "turn2-only-output",
              }),
              fixtureUpdate(scope, t2, { kind: "text", delta: "Turn 2 settled." }),
            ],
          },
        ],
  };

  return (
    <div className="flex h-[640px] flex-col overflow-hidden rounded-md border border-line-subtle bg-canvas">
      <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-line-subtle bg-elevated px-2.5 py-1.5">
        <Button
          size="xs"
          variant="secondary"
          data-fixture-step-interleaved
          onClick={() => setStepCount((n) => Math.min(INTERLEAVED_STEPS.length, n + 1))}
        >
          Step tool ({stepCount}/{INTERLEAVED_STEPS.length})
        </Button>
        <Button
          size="xs"
          variant="secondary"
          data-fixture-append-chunk
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => setChunks((n) => n + 1)}
        >
          Append chunk
        </Button>
        <Button
          size="xs"
          variant="outline"
          data-fixture-switch-session
          onClick={() => {
            setMinimal(false);
            setUseSessionB((b) => !b);
          }}
        >
          {useSessionB ? "Session A" : "Session B"}
        </Button>
        <Button
          size="xs"
          variant="ghost"
          data-fixture-toggle-minimal
          onClick={() => setMinimal((m) => !m)}
        >
          {minimal ? "Rich peer" : "Minimal peer"}
        </Button>
        <Button
          size="xs"
          variant="ghost"
          data-fixture-reset
          onClick={() => {
            setStepCount(0);
            setChunks(0);
            setMinimal(false);
            setUseSessionB(false);
          }}
        >
          Reset
        </Button>
      </div>
      <div className="min-h-0 flex-1">
        <AgentTranscript view={view} />
      </div>
    </div>
  );
}

function ApprovalsHarness({ startWithMultiField }: { readonly startWithMultiField: boolean }) {
  const returnFocusRef = useRef<HTMLInputElement>(null);
  const [scope, setScope] = useState<SessionScope>(RICH_SCOPE);
  const [permSeq, setPermSeq] = useState(1);
  const [mode, setMode] = useState<"none" | "permission" | "input" | "restored">(
    startWithMultiField ? "input" : "permission",
  );
  const [error, setError] = useState<SessionError | null>(null);
  const [replies, setReplies] = useState<readonly ChatReply[]>([]);

  const handleReply = (reply: ChatReply) => {
    setReplies((prev) => [...prev, reply]);
  };

  const t1 = fixtureTurn(scope, "t1", "s1");
  const currentPermRequest =
    permSeq === 1
      ? SAMPLE_PERMISSION_REQUEST.request
      : (() => {
          const updated = fixtureUpdate(scope, SAMPLE_PERMISSION_REQUEST.turn, {
            kind: "permissionRequested",
            requestId: `r-perm-${permSeq}`,
            toolCallId: "tool-edit-1",
            action: "Edit workspace file",
            target: "apps/desktop/src/features/chat/transcript/note.txt",
          });
          if (updated.kind !== "permissionRequested") {
            throw new Error("Expected permission request");
          }
          return updated;
        })();
  const pending =
    mode === "permission"
      ? {
          turn: SAMPLE_PERMISSION_REQUEST.turn,
          request: currentPermRequest,
        }
      : mode === "input"
        ? {
            turn: SAMPLE_INPUT_REQUEST.turn,
            request: SAMPLE_INPUT_REQUEST.request,
          }
        : null;

  const view: ChatView = {
    scope,
    capabilities: FULL_CAPABILITIES,
    model: null,
    draft: "",
    pending,
    error,
    onReply: handleReply,
    turns:
      mode === "restored"
        ? [
            {
              turn: t1,
              prompt: "Restored turn",
              updates: [
                fixtureUpdate(scope, t1, {
                  kind: "permissionRequested",
                  requestId: "r-perm-1",
                  toolCallId: "tool-edit-1",
                  action: "Edit workspace file",
                  target: "note.txt",
                }),
                fixtureUpdate(scope, t1, {
                  kind: "permissionResolved",
                  requestId: "r-perm-1",
                  decision: "deny",
                }),
                fixtureUpdate(scope, t1, {
                  kind: "inputRequested",
                  requestId: "r-stale-in",
                  prompt: "Expired question?",
                  choices: ["A", "B"],
                }),
                fixtureUpdate(scope, t1, { kind: "text", delta: "Reloaded conversation." }),
              ],
            },
          ]
        : [
            {
              turn: t1,
              prompt: "Await scoped decision",
              updates: [
                fixtureUpdate(scope, t1, {
                  kind: "text",
                  delta: "Waiting for your scoped decision before proceeding.",
                }),
              ],
            },
          ],
  };

  return (
    <div className="flex h-[680px] flex-col overflow-hidden rounded-md border border-line-subtle bg-canvas">
      <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-line-subtle bg-elevated px-2.5 py-1.5">
        <Button
          size="xs"
          variant="secondary"
          data-fixture-open-permission
          onClick={() => {
            setError(null);
            setPermSeq((n) => n + 1);
            setMode("permission");
          }}
        >
          Permission
        </Button>
        <Button
          size="xs"
          variant="secondary"
          data-fixture-open-input
          onClick={() => {
            setError(null);
            setMode("input");
          }}
        >
          Multi-field input
        </Button>
        <Button
          size="xs"
          variant="outline"
          data-fixture-host-loss
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => setError("interrupted")}
        >
          Host loss
        </Button>
        <Button size="xs" variant="outline" data-fixture-expire onClick={() => setMode("none")}>
          Expire
        </Button>
        <Button
          size="xs"
          variant="outline"
          data-fixture-replace-attempt
          onClick={() => {
            setError(null);
            setScope(REPLACED_SCOPE);
            setMode("permission");
          }}
        >
          Replace attempt
        </Button>
        <Button
          size="xs"
          variant="ghost"
          data-fixture-load-restored
          onClick={() => {
            setError(null);
            setMode("restored");
          }}
        >
          Restored
        </Button>
        <span
          data-fixture-reply-count
          className="ml-auto font-mono text-xs text-fg-muted tabular-nums"
        >
          Replies: {replies.length}
        </span>
      </div>
      <div className="min-h-0 flex-1">
        <AgentTranscript
          view={view}
          pendingInputFields={mode === "input" ? MULTI_FIELD_SPEC : undefined}
          returnFocusRef={returnFocusRef}
        />
      </div>
      <div className="flex shrink-0 flex-col gap-1 border-t border-line-subtle bg-surface px-3 py-2">
        <input
          ref={returnFocusRef}
          type="text"
          aria-label="Draft return focus target"
          data-fixture-return-focus
          placeholder="Focus returns here after decision"
          className="w-full rounded-sm border border-line-input bg-canvas px-2.5 py-1 text-xs text-fg outline-none focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-inset"
        />
        <pre
          data-fixture-replies
          className="m-0 max-h-20 overflow-auto rounded-sm border border-line-subtle bg-canvas p-1.5 font-mono text-xs text-fg-muted"
        >
          {JSON.stringify(replies)}
        </pre>
      </div>
    </div>
  );
}

export const interleavedAndStreaming = defineFixture({
  width: 680,
  render: () => <InterleavedHarness />,
});

export const approvalsAndInvalidation = defineFixture({
  width: 680,
  render: () => <ApprovalsHarness startWithMultiField={false} />,
});

export const multiFieldInputAndFocus = defineFixture({
  width: 560,
  render: () => <ApprovalsHarness startWithMultiField />,
});
