import { describe, expect, it } from "vitest";
import fixture from "../../../../../../../tests/compatibility/agent-sessions-v1.json";
import type {
  AttachmentId,
  SessionError,
  SessionScope,
  StopReason,
  TurnRef,
  TurnUpdate,
} from "../../../../../src/bindings/bindings";
import {
  capabilities,
  decodeSessionScope,
  id,
} from "../../../../../src/features/chat/session-codec";
import type { ChatView, LiveTurn } from "../../../../../src/features/chat/session-contract";
import { decodeEventFrame } from "../../../../../src/features/chat/session-frames";
import {
  formatHostLabel,
  formatSessionErrorMessage,
  isPendingActionable,
  mergeToolOutput,
  projectChatView,
  toTurnKey,
} from "../../../../../src/features/chat/transcript/transcript-projection";
import type {
  ProjectedToolCall,
  ProjectedTurn,
  TranscriptAttachment,
} from "../../../../../src/features/chat/transcript/transcript-projection";

const SAMPLE_SCOPE = decodeSessionScope(fixture.rich.scope);
const MINIMAL_SCOPE = decodeSessionScope(fixture.minimal.scope);

function decodeUpdate(scope: SessionScope, turn: TurnRef, raw: unknown): TurnUpdate {
  const frame = decodeEventFrame({
    protocolVersion: fixture.protocolVersion,
    scope,
    sequence: 1,
    event: { kind: "turn", turn, update: raw },
  });
  if (frame.event.kind !== "turn") {
    throw new Error(`Expected turn event, received ${frame.event.kind}`);
  }
  return frame.event.update;
}

function decodeTurnRef(scope: SessionScope, turnId: string, submissionId: string): TurnRef {
  const frame = decodeEventFrame({
    protocolVersion: fixture.protocolVersion,
    scope,
    sequence: 1,
    event: {
      kind: "turn",
      turn: { turnId, submissionId },
      update: { kind: "text", delta: "" },
    },
  });
  if (frame.event.kind !== "turn") {
    throw new Error("Expected turn frame");
  }
  return frame.event.turn;
}

function decodeAttachmentId(rawId: string): AttachmentId {
  return id<AttachmentId>(rawId);
}

function makeView(
  overrides: Partial<ChatView> & { readonly turns: readonly LiveTurn[] },
): ChatView {
  return {
    scope: SAMPLE_SCOPE,
    capabilities: capabilities({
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
    }),
    model: null,
    draft: "",
    pending: null,
    error: null,
    onReply: () => {},
    ...overrides,
  };
}

function getToolItems(turn: ProjectedTurn): readonly ProjectedToolCall[] {
  return turn.items.flatMap((item) => (item.kind === "tool" ? [item.tool] : []));
}

describe("transcript-projection", () => {
  it("AC1 settles interleaved tool calls with identical display labels under the correct turn without duplicate output", () => {
    const turn1 = decodeTurnRef(SAMPLE_SCOPE, "t1", "s1");
    const turn2 = decodeTurnRef(SAMPLE_SCOPE, "t2", "s2");
    const updates1: readonly TurnUpdate[] = [
      decodeUpdate(SAMPLE_SCOPE, turn1, {
        kind: "tool",
        toolCallId: "tc-1",
        title: "Run check",
        status: "pending",
        output: "",
      }),
      decodeUpdate(SAMPLE_SCOPE, turn1, {
        kind: "tool",
        toolCallId: "tc-2",
        title: "Run check",
        status: "pending",
        output: "",
      }),
      decodeUpdate(SAMPLE_SCOPE, turn1, {
        kind: "tool",
        toolCallId: "tc-1",
        title: "Run check",
        status: "running",
        output: "step 1\n",
      }),
      decodeUpdate(SAMPLE_SCOPE, turn1, {
        kind: "tool",
        toolCallId: "tc-2",
        title: "Run check",
        status: "running",
        output: "alpha\n",
      }),
      decodeUpdate(SAMPLE_SCOPE, turn1, {
        kind: "tool",
        toolCallId: "tc-2",
        title: "Run check",
        status: "running",
        output: "alpha\nbeta\n",
      }),
      decodeUpdate(SAMPLE_SCOPE, turn1, {
        kind: "tool",
        toolCallId: "tc-2",
        title: "Run check",
        status: "completed",
        output: "alpha\nbeta\n",
      }),
      decodeUpdate(SAMPLE_SCOPE, turn1, {
        kind: "tool",
        toolCallId: "tc-1",
        title: "Run check",
        status: "running",
        output: "step 2\n",
      }),
      decodeUpdate(SAMPLE_SCOPE, turn1, {
        kind: "tool",
        toolCallId: "tc-1",
        title: "",
        status: "completed",
        output: "",
      }),
    ];
    const updates2: readonly TurnUpdate[] = [
      decodeUpdate(SAMPLE_SCOPE, turn2, {
        kind: "tool",
        toolCallId: "tc-3",
        title: "Run check",
        status: "failed",
        output: "turn 2 failure",
      }),
    ];

    const projected = projectChatView(
      makeView({
        turns: [
          { turn: turn1, prompt: "First turn", updates: updates1 },
          { turn: turn2, prompt: "Second turn", updates: updates2 },
        ],
      }),
    );

    expect(projected.turns).toHaveLength(2);
    const firstTurn = projected.turns[0];
    const secondTurn = projected.turns[1];
    if (!firstTurn || !secondTurn) throw new Error("Expected two projected turns");

    const turn1Tools = getToolItems(firstTurn);
    expect(turn1Tools).toHaveLength(2);
    expect(turn1Tools.map((tool) => tool.toolCallId)).toEqual(["tc-1", "tc-2"]);
    expect(turn1Tools[0]?.title).toBe("Run check");
    expect(turn1Tools[0]?.status).toBe("completed");
    expect(turn1Tools[0]?.output).toBe("step 1\nstep 2\n");
    expect(turn1Tools[1]?.title).toBe("Run check");
    expect(turn1Tools[1]?.status).toBe("completed");
    expect(turn1Tools[1]?.output).toBe("alpha\nbeta\n");

    const turn2Tools = getToolItems(secondTurn);
    expect(turn2Tools).toHaveLength(1);
    expect(turn2Tools[0]?.toolCallId).toBe("tc-3");
    expect(turn2Tools[0]?.status).toBe("failed");
    expect(turn2Tools[0]?.output).toBe("turn 2 failure");
  });

  it("merges incremental, cumulative snapshot, repeated, and empty tool output without duplication", () => {
    expect(mergeToolOutput("", "hello")).toBe("hello");
    expect(mergeToolOutput("hello", "")).toBe("hello");
    expect(mergeToolOutput("alpha\n", "alpha\n")).toBe("alpha\n");
    expect(mergeToolOutput("alpha\n", "alpha\nbeta\n")).toBe("alpha\nbeta\n");
    expect(mergeToolOutput("alpha\nbeta\n", "beta\n")).toBe("alpha\nbeta\n");
    expect(mergeToolOutput("step 1\n", "step 2\n")).toBe("step 1\nstep 2\n");
  });

  it("AC2 replays rich and minimal compatibility traces through the same projector", () => {
    const richTurnsMap = new Map<
      string,
      { turn: TurnRef; prompt: string; updates: TurnUpdate[] }
    >();
    for (const step of fixture.rich.steps) {
      if (
        step.command.kind === "submit" &&
        step.command.turn !== undefined &&
        step.command.text !== undefined
      ) {
        const ref = decodeTurnRef(
          SAMPLE_SCOPE,
          step.command.turn.turnId,
          step.command.turn.submissionId,
        );
        richTurnsMap.set(toTurnKey(ref), { turn: ref, prompt: step.command.text, updates: [] });
      }
      for (const entry of step.events) {
        const decoded = decodeEventFrame({
          protocolVersion: fixture.protocolVersion,
          scope: SAMPLE_SCOPE,
          ...entry,
        });
        if (decoded.event.kind === "turn") {
          const bucket = richTurnsMap.get(toTurnKey(decoded.event.turn));
          if (bucket) bucket.updates.push(decoded.event.update);
        }
      }
    }

    const richProjected = projectChatView(
      makeView({
        scope: SAMPLE_SCOPE,
        turns: Array.from(richTurnsMap.values()),
      }),
    );
    expect(richProjected.hostLabel).toBe("WSL (Ubuntu)");
    expect(richProjected.turns).toHaveLength(2);

    const richTurn1 = richProjected.turns[0];
    const richTurn2 = richProjected.turns[1];
    if (!richTurn1 || !richTurn2) throw new Error("Expected two rich turns");

    expect(richTurn1.delivery).toBe("acknowledged");
    expect(richTurn1.status).toBe("completed");
    expect(richTurn1.items.some((item) => item.kind === "plan")).toBe(true);
    expect(richTurn1.diffSummary).toEqual({
      fileCount: 1,
      additions: 1,
      deletions: 1,
      files: [{ path: "note.txt", additions: 1, deletions: 1 }],
    });
    const richTurn1Tools = getToolItems(richTurn1);
    expect(richTurn1Tools).toHaveLength(1);
    expect(richTurn1Tools[0]?.status).toBe("denied");
    expect(richTurn1Tools[0]?.output).toBe("Skipped");
    expect(richTurn1Tools[0]?.diffs).toHaveLength(1);
    expect(richTurn1.receipts).toHaveLength(1);
    expect(richTurn1.receipts[0]?.kind).toBe("permission");
    expect(richTurn1.receipts[0]?.status).toBe("deny");

    const turn2Text = richTurn2.items
      .flatMap((item) => (item.kind === "text" ? [item.text] : []))
      .join("");
    expect(turn2Text).toBe("Edit denied.");
    expect(richTurn2.receipts).toHaveLength(1);
    expect(richTurn2.receipts[0]?.kind).toBe("input");
    expect(richTurn2.receipts[0]?.status).toBe("resolved");

    // Minimal trace (synthetic fifth provider, all capabilities false, model null)
    const minimalTurnsMap = new Map<
      string,
      { turn: TurnRef; prompt: string; updates: TurnUpdate[] }
    >();
    let minimalCaps = capabilities({});
    for (const step of fixture.minimal.steps) {
      if (
        step.command.kind === "submit" &&
        step.command.turn !== undefined &&
        step.command.text !== undefined
      ) {
        const ref = decodeTurnRef(
          MINIMAL_SCOPE,
          step.command.turn.turnId,
          step.command.turn.submissionId,
        );
        minimalTurnsMap.set(toTurnKey(ref), { turn: ref, prompt: step.command.text, updates: [] });
      }
      for (const entry of step.events) {
        const decoded = decodeEventFrame({
          protocolVersion: fixture.protocolVersion,
          scope: MINIMAL_SCOPE,
          ...entry,
        });
        if (decoded.event.kind === "ready") {
          minimalCaps = decoded.event.capabilities;
        } else if (decoded.event.kind === "turn") {
          const bucket = minimalTurnsMap.get(toTurnKey(decoded.event.turn));
          if (bucket) bucket.updates.push(decoded.event.update);
        }
      }
    }

    const minimalProjected = projectChatView(
      makeView({
        scope: MINIMAL_SCOPE,
        capabilities: minimalCaps,
        turns: Array.from(minimalTurnsMap.values()),
      }),
    );
    expect(minimalProjected.hostLabel).toBe("Windows");
    expect(minimalProjected.turns).toHaveLength(1);
    const minTurn = minimalProjected.turns[0];
    if (!minTurn) throw new Error("Expected minimal turn");
    expect(minTurn.items).toHaveLength(1);
    expect(minTurn.items[0]?.kind).toBe("text");
    expect(minTurn.diffSummary).toBeNull();
    expect(minTurn.context).toBeNull();
    expect(minTurn.receipts).toHaveLength(0);
    expect(minTurn.attachments).toHaveLength(0);
    expect(minimalProjected.pendingActionable).toBe(false);
  });

  it("AC2 projects delivery, context (including zero limit), childWork, attachments, stop reasons, failures, and unknown updates safely", () => {
    const turn = decodeTurnRef(SAMPLE_SCOPE, "t-all", "s-all");
    const attachment: TranscriptAttachment = {
      id: decodeAttachmentId("att-1"),
      label: "notes.md",
      kind: "file",
      sizeLabel: "2 KB",
    };

    const unknownRaw: unknown = { kind: "futureCanvas", payload: { secret: 1 } };
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- simulating future unrecognized runtime update
    const unknownUpdate = unknownRaw as TurnUpdate;

    const updates: readonly TurnUpdate[] = [
      decodeUpdate(SAMPLE_SCOPE, turn, { kind: "delivery", state: "unconfirmed" }),
      decodeUpdate(SAMPLE_SCOPE, turn, { kind: "text", delta: "Part 1 " }),
      decodeUpdate(SAMPLE_SCOPE, turn, { kind: "context", used: 42, limit: 0 }),
      decodeUpdate(SAMPLE_SCOPE, turn, { kind: "text", delta: "Part 2" }),
      decodeUpdate(SAMPLE_SCOPE, turn, {
        kind: "childWork",
        taskId: "child-1",
        title: "Verify",
        status: "running",
      }),
      decodeUpdate(SAMPLE_SCOPE, turn, {
        kind: "childWork",
        taskId: "child-2",
        title: "Verify",
        status: "pending",
      }),
      decodeUpdate(SAMPLE_SCOPE, turn, {
        kind: "childWork",
        taskId: "child-1",
        title: "Verify",
        status: "completed",
      }),
      unknownUpdate,
      decodeUpdate(SAMPLE_SCOPE, turn, { kind: "text", delta: "After unknown." }),
      decodeUpdate(SAMPLE_SCOPE, turn, { kind: "failed", error: "interrupted" }),
    ];

    const projected = projectChatView(makeView({ turns: [{ turn, prompt: "Run all", updates }] }), {
      [toTurnKey(turn)]: [attachment],
    });
    const projectedTurn = projected.turns[0];
    if (!projectedTurn) throw new Error("Expected projected turn");

    expect(projectedTurn.delivery).toBe("unconfirmed");
    expect(projectedTurn.attachments).toEqual([attachment]);
    expect(projectedTurn.context).toEqual({ used: 42, limit: 0 });
    expect(projectedTurn.status).toBe("failed");
    expect(projectedTurn.error).toBe("interrupted");

    const textItems = projectedTurn.items.flatMap((item) =>
      item.kind === "text" ? [item.text] : [],
    );
    expect(textItems).toEqual(["Part 1 Part 2", "After unknown."]);

    const childGroups = projectedTurn.items.flatMap((item) =>
      item.kind === "childWork" ? [item.tasks] : [],
    );
    expect(childGroups).toHaveLength(1);
    expect(childGroups[0]?.map((task) => [task.taskId, task.status])).toEqual([
      ["child-1", "completed"],
      ["child-2", "pending"],
    ]);

    const unknownItems = projectedTurn.items.flatMap((item) =>
      item.kind === "unknown" ? [item.rawKind] : [],
    );
    expect(unknownItems).toEqual(["futureCanvas"]);

    const stopReasons: readonly StopReason[] = [
      "endTurn",
      "cancelled",
      "maxTokens",
      "maxTurnRequests",
      "refusal",
      "error",
    ];
    for (const reason of stopReasons) {
      const stopTurn = decodeTurnRef(SAMPLE_SCOPE, `stop-${reason}`, "s1");
      const stopProjected = projectChatView(
        makeView({
          turns: [
            {
              turn: stopTurn,
              prompt: "Check stop",
              updates: [decodeUpdate(SAMPLE_SCOPE, stopTurn, { kind: "completed", reason })],
            },
          ],
        }),
      );
      expect(stopProjected.turns[0]?.stopReason).toBe(reason);
    }

    const errors: readonly SessionError[] = [
      "invalid",
      "stale",
      "unsupported",
      "unavailable",
      "authenticationRequired",
      "interrupted",
      "conflict",
      "timeout",
    ];
    for (const error of errors) {
      expect(formatSessionErrorMessage(error).length).toBeGreaterThan(5);
    }
    expect(formatHostLabel({ kind: "macos" })).toBe("macOS");
    expect(formatHostLabel({ kind: "linux" })).toBe("Linux");
  });

  it("AC4 invalidates pending controls on error, missing capability, resolution, or completion, and preserves reloaded receipts read-only", () => {
    const turn = decodeTurnRef(SAMPLE_SCOPE, "t1", "s1");
    const permRequest = decodeUpdate(SAMPLE_SCOPE, turn, {
      kind: "permissionRequested",
      requestId: "r1",
      toolCallId: "tool1",
      action: "edit",
      target: "note.txt",
    });
    const inputRequest = decodeUpdate(SAMPLE_SCOPE, turn, {
      kind: "inputRequested",
      requestId: "r2",
      prompt: "Length?",
      choices: ["Short", "Long"],
    });
    if (permRequest.kind !== "permissionRequested" || inputRequest.kind !== "inputRequested") {
      throw new Error("Expected request updates");
    }

    const activeView = makeView({
      turns: [{ turn, prompt: "Edit note", updates: [permRequest] }],
      pending: { turn, request: permRequest },
    });
    expect(isPendingActionable(activeView)).toBe(true);
    expect(projectChatView(activeView).pendingActionable).toBe(true);
    expect(projectChatView(activeView).turns[0]?.receipts).toHaveLength(0);

    // Host loss invalidates pending controls
    const disconnected = makeView({
      ...activeView,
      error: "interrupted",
    });
    expect(isPendingActionable(disconnected)).toBe(false);
    expect(projectChatView(disconnected).pendingActionable).toBe(false);
    expect(projectChatView(disconnected).pendingInvalidReason).toContain("interrupted");

    // Missing capability invalidates pending controls
    expect(
      isPendingActionable(
        makeView({
          ...activeView,
          capabilities: capabilities({ input: true }),
        }),
      ),
    ).toBe(false);
    expect(
      isPendingActionable(
        makeView({
          turns: [{ turn, prompt: "Ask", updates: [inputRequest] }],
          pending: { turn, request: inputRequest },
          capabilities: capabilities({ permissions: true }),
        }),
      ),
    ).toBe(false);

    // Already resolved or completed turn invalidates pending controls
    const resolvedPerm = decodeUpdate(SAMPLE_SCOPE, turn, {
      kind: "permissionResolved",
      requestId: "r1",
      decision: "deny",
    });
    expect(
      isPendingActionable(
        makeView({
          turns: [{ turn, prompt: "Edit", updates: [permRequest, resolvedPerm] }],
          pending: { turn, request: permRequest },
        }),
      ),
    ).toBe(false);
    expect(
      isPendingActionable(
        makeView({
          turns: [
            {
              turn,
              prompt: "Edit",
              updates: [
                permRequest,
                decodeUpdate(SAMPLE_SCOPE, turn, { kind: "completed", reason: "cancelled" }),
              ],
            },
          ],
          pending: { turn, request: permRequest },
        }),
      ),
    ).toBe(false);

    // Reloaded history with pending === null keeps unresolved requests strictly as expired read-only receipts
    const reloaded = projectChatView(
      makeView({
        turns: [
          {
            turn,
            prompt: "Old turn",
            updates: [permRequest, inputRequest],
          },
        ],
        pending: null,
      }),
    );
    expect(reloaded.pendingActionable).toBe(false);
    expect(reloaded.turns[0]?.receipts).toEqual([
      {
        kind: "permission",
        requestId: "r1",
        toolCallId: "tool1",
        action: "edit",
        target: "note.txt",
        status: "expired",
      },
      {
        kind: "input",
        requestId: "r2",
        prompt: "Length?",
        status: "expired",
      },
    ]);
  });

  it("retires standalone diffs when the owning tool arrives in either order without shifting plan or childWork indices", () => {
    const turn = decodeTurnRef(SAMPLE_SCOPE, "t-diff", "s-diff");
    const toolFirst = projectChatView(
      makeView({
        turns: [
          {
            turn,
            prompt: "tool then diff",
            updates: [
              decodeUpdate(SAMPLE_SCOPE, turn, {
                kind: "tool",
                toolCallId: "tc-d",
                title: "Edit",
                status: "running",
                output: "",
              }),
              decodeUpdate(SAMPLE_SCOPE, turn, {
                kind: "diff",
                toolCallId: "tc-d",
                path: "note.ts",
                patch: "-v1\n+v2",
              }),
              decodeUpdate(SAMPLE_SCOPE, turn, {
                kind: "diff",
                toolCallId: "tc-d",
                path: "note.ts",
                patch: "-v1\n+v3",
              }),
            ],
          },
        ],
      }),
    );
    const toolFirstTurn = toolFirst.turns[0];
    if (!toolFirstTurn) throw new Error("Expected turn");
    expect(toolFirstTurn.items.filter((item) => item.kind === "diff")).toHaveLength(0);
    const toolFirstCards = getToolItems(toolFirstTurn);
    expect(toolFirstCards).toHaveLength(1);
    expect(toolFirstCards[0]?.diffs).toHaveLength(1);
    expect(toolFirstCards[0]?.diffs[0]?.lines.at(-1)?.text).toBe("+v3");

    const diffFirst = projectChatView(
      makeView({
        turns: [
          {
            turn,
            prompt: "diff then plan then childWork then tool then diff",
            updates: [
              decodeUpdate(SAMPLE_SCOPE, turn, {
                kind: "diff",
                toolCallId: "tc-d",
                path: "note.ts",
                patch: "-v1\n+v2",
              }),
              decodeUpdate(SAMPLE_SCOPE, turn, { kind: "plan", steps: ["Step A"] }),
              decodeUpdate(SAMPLE_SCOPE, turn, {
                kind: "childWork",
                taskId: "child-a",
                title: "Audit",
                status: "running",
              }),
              decodeUpdate(SAMPLE_SCOPE, turn, {
                kind: "tool",
                toolCallId: "tc-d",
                title: "Edit",
                status: "completed",
                output: "done",
              }),
              decodeUpdate(SAMPLE_SCOPE, turn, {
                kind: "diff",
                toolCallId: "tc-d",
                path: "note.ts",
                patch: "-v1\n+v3",
              }),
              decodeUpdate(SAMPLE_SCOPE, turn, { kind: "plan", steps: ["Step A", "Step B"] }),
              decodeUpdate(SAMPLE_SCOPE, turn, {
                kind: "childWork",
                taskId: "child-a",
                title: "Audit",
                status: "completed",
              }),
            ],
          },
        ],
      }),
    );
    const diffFirstTurn = diffFirst.turns[0];
    if (!diffFirstTurn) throw new Error("Expected turn");
    expect(diffFirstTurn.items.filter((item) => item.kind === "diff")).toHaveLength(0);
    const diffFirstCards = getToolItems(diffFirstTurn);
    expect(diffFirstCards).toHaveLength(1);
    expect(diffFirstCards[0]?.diffs).toHaveLength(1);
    expect(diffFirstCards[0]?.diffs[0]?.lines.at(-1)?.text).toBe("+v3");

    const plans = diffFirstTurn.items.filter((item) => item.kind === "plan");
    expect(plans).toHaveLength(1);
    expect(plans[0]?.steps).toEqual(["Step A", "Step B"]);

    const children = diffFirstTurn.items.filter((item) => item.kind === "childWork");
    expect(children).toHaveLength(1);
    expect(children[0]?.tasks).toEqual([
      { taskId: "child-a", title: "Audit", status: "completed" },
    ]);
  });
});
