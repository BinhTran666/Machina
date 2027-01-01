import { afterEach, describe, expect, it } from "vitest";
import fixture from "../../../../../../../tests/compatibility/agent-sessions-v1.json";
import type {
  AttachmentId,
  Capabilities,
  EventFrame,
  ModelSelection,
  RequestId,
  SessionScope,
  SubmissionId,
  TurnId,
  TurnRef,
} from "../../../../../src/bindings/bindings";
import { createLiveSessionController } from "../../../../../src/features/chat/interaction/live-session-transport";
import { createScriptedHostClient } from "../../../../../src/features/chat/interaction/scripted-host-client";
import type { SessionSnapshot } from "../../../../../src/features/chat/interaction/live-session-types";
import { decodeSessionScope, selection } from "../../../../../src/features/chat/session-codec";
import {
  decodeCommandFrame,
  decodeEventFrame,
} from "../../../../../src/features/chat/session-frames";
import { EMPTY_CAPABILITIES } from "../../../../../src/features/chat/interaction/live-session-errors";

const BASE = {
  worktreeId: "Oak/a",
  providerId: "sample",
  profileId: 7,
  sessionId: "main",
  attemptId: "a1",
};
const WIN = decodeSessionScope({ ...BASE, host: { kind: "windows" } });
const WSL = decodeSessionScope({ ...BASE, host: { kind: "wsl", distro: "Ubuntu" } });
const WSL_A2 = decodeSessionScope({ ...WSL, attemptId: "a2" });
const FIFTH = decodeSessionScope(fixture.minimal.scope);

const FULL_CAPS: Capabilities = {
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
};

const makeEvent = (scope: SessionScope, sequence: number, event: unknown): EventFrame =>
  decodeEventFrame({ protocolVersion: 1, scope, sequence, event });
const makeModel = (modelId: string, effort: string | null): ModelSelection =>
  selection({ modelId, effort });
const asAtt = (value: string): AttachmentId =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test helper creates valid wire IDs
  value as AttachmentId;
const asReq = (value: string): RequestId =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test helper creates valid wire IDs
  value as RequestId;
const makeTurn = (turnId: string, submissionId: string): TurnRef =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test helper creates valid wire IDs
  ({ turnId: turnId as TurnId, submissionId: submissionId as SubmissionId });

async function flushMicrotasks(count = 12): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    await Promise.resolve();
  }
}

const activeControllers: { dispose: () => void }[] = [];
afterEach(() => {
  while (activeControllers.length > 0) {
    activeControllers.pop()?.dispose();
  }
});

function setup(options?: { draftSaveDebounceMs?: number; withSnapshot?: boolean }) {
  const client = createScriptedHostClient();
  const controller = createLiveSessionController({
    hostClient: client,
    ...(options?.withSnapshot === false ? {} : { snapshotSource: client.snapshotSource }),
    draftSaveDebounceMs: options?.draftSaveDebounceMs ?? 0,
  });
  activeControllers.push(controller);
  return { client, controller };
}

describe("live session transport controller", () => {
  it("AC1 & AC2: handles simultaneous Windows/WSL sessions, foreign-scope rejection, sequence gap stale, and clean resync", async () => {
    const { client, controller } = setup();
    await controller.connectSession(WIN, { capabilities: FULL_CAPS });
    await controller.connectSession(WSL, { capabilities: FULL_CAPS });
    client.enqueueEvent(makeEvent(WIN, 1, { kind: "ready", capabilities: FULL_CAPS, model: null }));
    client.enqueueEvent(makeEvent(WSL, 1, { kind: "ready", capabilities: FULL_CAPS, model: null }));
    await flushMicrotasks();

    controller.setDraft(WIN, "win draft");
    controller.setDraft(WSL, "wsl draft");
    await controller.submitDraft(WSL);
    const wslSubmit = client.getRecordedCommands().find((c) => c.command.kind === "submit");
    if (!wslSubmit || wslSubmit.command.kind !== "submit") throw new Error("Expected WSL submit");
    const wslTurn = wslSubmit.command.turn;

    // Foreign event aimed at WIN queue must be rejected cleanly.
    client.enqueueEventFor(
      WIN,
      makeEvent(WSL, 1, { kind: "turn", turn: wslTurn, update: { kind: "text", delta: "WRONG" } }),
    );
    client.enqueueEvent(
      makeEvent(WSL, 2, { kind: "turn", turn: wslTurn, update: { kind: "text", delta: "OK " } }),
    );
    client.enqueueEvent(
      makeEvent(WSL, 3, {
        kind: "turn",
        turn: wslTurn,
        update: { kind: "tool", toolCallId: "t1", title: "Read", status: "completed", output: "r" },
      }),
    );
    await flushMicrotasks();
    expect(controller.getSessionState(WIN).rejectedEventCount).toBe(1);
    expect(controller.getSessionState(WSL).turns[0]?.text).toBe("OK ");

    // Sequence gap (jump 3 -> 5) marks stale and prepares snapshot resync without double-append.
    client.enqueueEvent(
      makeEvent(WSL, 5, { kind: "turn", turn: wslTurn, update: { kind: "text", delta: "GAP" } }),
    );
    await flushMicrotasks();
    expect(controller.getSessionState(WSL).connectionStatus).toBe("stale");
    expect(controller.getSessionState(WSL).resyncRequired).toBe(true);

    // Missing history cannot repair a sequence gap or authorize new writes.
    client.setSnapshot(WSL, null);
    await controller.resyncSession(WSL);
    expect(controller.getSessionState(WSL).connectionStatus).toBe("stale");
    expect(controller.getSessionState(WSL).resyncRequired).toBe(true);

    const snapshot: SessionSnapshot = {
      scope: WSL,
      resumeAfter: 5,
      capabilities: FULL_CAPS,
      records: [
        { kind: "intent", frame: wslSubmit },
        {
          kind: "event",
          frame: makeEvent(WSL, 2, {
            kind: "turn",
            turn: wslTurn,
            update: { kind: "text", delta: "OK " },
          }),
        },
        {
          kind: "event",
          frame: makeEvent(WSL, 3, {
            kind: "turn",
            turn: wslTurn,
            update: {
              kind: "tool",
              toolCallId: "t1",
              title: "Read",
              status: "completed",
              output: "r",
            },
          }),
        },
        {
          kind: "event",
          frame: makeEvent(WSL, 4, {
            kind: "turn",
            turn: wslTurn,
            update: { kind: "text", delta: "recovered." },
          }),
        },
        {
          kind: "event",
          frame: makeEvent(WSL, 5, {
            kind: "turn",
            turn: wslTurn,
            update: { kind: "completed", reason: "endTurn" },
          }),
        },
      ],
    };
    client.setSnapshot(WSL, snapshot);
    await controller.resyncSession(WSL);
    await flushMicrotasks();
    const resynced = controller.getSessionState(WSL);
    expect(resynced.connectionStatus).toBe("ready");
    expect(resynced.turns[0]?.text).toBe("OK recovered.");
    expect(resynced.turns[0]?.tools).toHaveLength(1);
    expect(controller.getDraftState(WIN).draft).toBe("win draft");
  });

  it("AC3: enforces capability gating, exact outbound counts, steer submissionId, and queue pausing on failure", async () => {
    const { client, controller } = setup();
    await controller.connectSession(WSL);
    client.enqueueEvent(
      makeEvent(WSL, 1, {
        kind: "ready",
        capabilities: { ...EMPTY_CAPABILITIES, modelSelection: true },
        model: null,
      }),
    );
    await flushMicrotasks();
    client.clearRecordedCommands();

    controller.setDraft(WSL, "Blocked actions");
    expect(await controller.submitDraft(WSL, [asAtt("note")])).toBe(false);
    expect(await controller.queueFollowUp(WSL)).toBe(false);
    expect(await controller.steerTurn(WSL)).toBe(false);
    expect(await controller.selectModel(WSL, makeModel("local", "high"))).toBe(false);
    expect(client.getRecordedCommands()).toHaveLength(0);

    expect(await controller.selectModel(WSL, makeModel("local", null))).toBe(true);
    expect(client.getRecordedCommands()).toHaveLength(1);

    // Upgrade to full capabilities and exercise send, steer, queue pause on failure, and resume.
    client.enqueueEvent(
      makeEvent(WSL, 2, {
        kind: "ready",
        capabilities: FULL_CAPS,
        model: makeModel("local", "low"),
      }),
    );
    await flushMicrotasks();
    client.clearRecordedCommands();

    controller.setDraft(WSL, "Primary");
    expect(await controller.submitDraft(WSL, [asAtt("note")])).toBe(true);
    const primary = client.getRecordedCommands()[0];
    if (!primary || primary.command.kind !== "submit") throw new Error("Expected primary submit");

    controller.setDraft(WSL, "Steer now");
    expect(await controller.steerTurn(WSL)).toBe(true);
    const steer = client.getRecordedCommands()[1];
    if (!steer || steer.command.kind !== "submit") throw new Error("Expected steer submit");
    expect(steer.command.turn.turnId).toBe(primary.command.turn.turnId);
    expect(steer.command.turn.submissionId).not.toBe(primary.command.turn.submissionId);
    expect(steer.command.mode).toBe("steer");

    controller.setDraft(WSL, "Queued 1");
    expect(await controller.queueFollowUp(WSL)).toBe(true);
    controller.setDraft(WSL, "Queued 2");
    expect(await controller.queueFollowUp(WSL)).toBe(true);
    // Only the first queued item is sent on the wire while the turn is active.
    const queuedSubmits = client
      .getRecordedCommands()
      .filter((c) => c.command.kind === "submit" && c.command.mode === "queue");
    expect(queuedSubmits).toHaveLength(1);

    // Turn fails -> queue pauses, second queued item is NOT dispatched automatically.
    client.enqueueEvent(
      makeEvent(WSL, 3, {
        kind: "turn",
        turn: steer.command.turn,
        update: { kind: "failed", error: "unavailable" },
      }),
    );
    await flushMicrotasks();
    expect(controller.getSessionState(WSL).queuePaused).toBe(true);
    const queuedAfterFail = client
      .getRecordedCommands()
      .filter((c) => c.command.kind === "submit" && c.command.mode === "queue");
    expect(queuedAfterFail).toHaveLength(1);

    // Explicit resume dispatches the second (unsent) waiting item once without replaying Queued 1.
    await controller.resumeQueue(WSL);
    await flushMicrotasks();
    const queuedAfterResume = client
      .getRecordedCommands()
      .filter((c) => c.command.kind === "submit" && c.command.mode === "queue");
    expect(queuedAfterResume).toHaveLength(2);
    expect(
      queuedAfterResume.map((c) => (c.command.kind === "submit" ? c.command.text : "")),
    ).toEqual(["Queued 1", "Queued 2"]);
  });

  it("AC4: forwards exactly one decision while in flight and restores cold snapshots with zero outbound writes", async () => {
    const { client, controller } = setup();
    const t1 = makeTurn("t1", "s1");
    client.setSnapshot(WSL, {
      scope: WSL,
      resumeAfter: 3,
      capabilities: FULL_CAPS,
      records: [
        {
          kind: "intent",
          frame: decodeCommandFrame({
            protocolVersion: 1,
            scope: WSL,
            command: {
              kind: "submit",
              turn: t1,
              mode: "send",
              text: "Unconfirmed work",
              attachments: [],
            },
          }),
        },
        {
          kind: "event",
          frame: makeEvent(WSL, 2, {
            kind: "turn",
            turn: t1,
            update: {
              kind: "permissionRequested",
              requestId: asReq("r-old"),
              toolCallId: "tool-1",
              action: "edit",
              target: "note.txt",
            },
          }),
        },
        {
          kind: "intent",
          frame: decodeCommandFrame({
            protocolVersion: 1,
            scope: WSL,
            command: { kind: "saveDraft", text: "Unsent restored draft" },
          }),
        },
      ],
    });

    await controller.connectSession(WSL);
    await flushMicrotasks();
    expect(controller.getDraftState(WSL).draft).toBe("Unsent restored draft");
    expect(controller.getChatView(WSL).pending).toBeNull();
    expect(controller.getSessionState(WSL).turns[0]?.status).toBe("uncertain_delivery");
    // Only resume (read-only stream cursor command) may be sent; zero submit/permission/input writes!
    expect(
      client
        .getRecordedCommands()
        .filter(
          (c) =>
            c.command.kind === "submit" ||
            c.command.kind === "permission" ||
            c.command.kind === "input",
        ),
    ).toHaveLength(0);

    // Now test single-flight permission reply lock.
    let resolveSubmit!: () => void;
    client.setSubmitHandler((frame) =>
      frame.command.kind === "permission"
        ? new Promise((resolve) => {
            resolveSubmit = () => resolve({ ok: true, value: undefined });
          })
        : { ok: true, value: undefined },
    );
    const t2 = makeTurn("t2", "s2");
    client.enqueueEvent(
      makeEvent(WSL, 4, {
        kind: "turn",
        turn: t2,
        update: {
          kind: "permissionRequested",
          requestId: asReq("r-live"),
          toolCallId: "tool-2",
          action: "edit",
          target: "live.txt",
        },
      }),
    );
    await flushMicrotasks();
    const reply = {
      scope: WSL,
      command: {
        kind: "permission" as const,
        turn: t2,
        requestId: asReq("r-live"),
        decision: "allowOnce" as const,
      },
    };
    const first = controller.replyToPending(WSL, reply);
    const second = controller.replyToPending(WSL, reply);
    expect(await second).toBe(false);
    resolveSubmit();
    expect(await first).toBe(true);
    expect(
      client.getRecordedCommands().filter((c) => c.command.kind === "permission"),
    ).toHaveLength(1);
  });

  it("AC5: reconnects with new attemptId aborting old waiter and runs minimal fifth provider", async () => {
    const { client, controller } = setup();
    await controller.connectSession(WSL, { capabilities: FULL_CAPS });
    controller.setDraft(WSL, "Keep across reconnect");
    await flushMicrotasks();
    expect(client.getPendingWaiterCount(WSL)).toBe(1);

    await controller.connectSession(WSL_A2, { capabilities: FULL_CAPS });
    await flushMicrotasks();
    expect(client.getPendingWaiterCount(WSL)).toBe(0);
    expect(controller.getDraftState(WSL_A2).draft).toBe("Keep across reconnect");

    client.enqueueEvent(
      makeEvent(FIFTH, 1, {
        kind: "ready",
        capabilities: { futureGrant: true },
        model: null,
      }),
    );
    await controller.connectSession(FIFTH);
    await flushMicrotasks();
    controller.setDraft(FIFTH, "Hello");
    expect(await controller.submitDraft(FIFTH)).toBe(true);
    const cmd = client
      .getRecordedCommands()
      .find((c) => c.scope.providerId === "fifth" && c.command.kind === "submit");
    if (!cmd || cmd.command.kind !== "submit") throw new Error("Expected fifth submit");
    client.enqueueEvent(
      makeEvent(FIFTH, 2, {
        kind: "turn",
        turn: cmd.command.turn,
        update: { kind: "text", delta: "Hello back" },
      }),
    );
    client.enqueueEvent(
      makeEvent(FIFTH, 3, {
        kind: "turn",
        turn: cmd.command.turn,
        update: { kind: "completed", reason: "endTurn" },
      }),
    );
    await flushMicrotasks();
    expect(controller.getSessionState(FIFTH).turns[0]?.text).toBe("Hello back");
    expect(controller.getSessionState(FIFTH).capabilities).toEqual(EMPTY_CAPABILITIES);
  });
});
