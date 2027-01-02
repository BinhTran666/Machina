import { afterEach, describe, expect, it } from "vitest";
import type {
  Capabilities,
  CommandFrame,
  EventFrame,
  RequestId,
  SessionScope,
  SubmissionId,
  TurnId,
  TurnRef,
} from "../../../../../src/bindings/bindings";
import { createLiveSessionController } from "../../../../../src/features/chat/interaction/live-session-transport";
import { createScriptedHostClient } from "../../../../../src/features/chat/interaction/scripted-host-client";
import type { SessionSnapshot } from "../../../../../src/features/chat/interaction/live-session-types";
import { decodeSessionScope } from "../../../../../src/features/chat/session-codec";
import {
  decodeCommandFrame,
  decodeEventFrame,
} from "../../../../../src/features/chat/session-frames";

const BASE = {
  worktreeId: "Oak/a",
  providerId: "sample",
  profileId: 7,
  sessionId: "main",
  attemptId: "a1",
};
const WSL = decodeSessionScope({ ...BASE, host: { kind: "wsl", distro: "Ubuntu" } });
const WSL_A2 = decodeSessionScope({ ...WSL, attemptId: "a2" });
const WSL_A3 = decodeSessionScope({ ...WSL, attemptId: "a3" });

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
const makeTurn = (turnId: string, submissionId: string): TurnRef =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test helper creates valid wire IDs
  ({ turnId: turnId as TurnId, submissionId: submissionId as SubmissionId });
const asReq = (value: string): RequestId =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test helper creates valid wire IDs
  value as RequestId;

async function flushMicrotasks(count = 16): Promise<void> {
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

describe("cold restore identity allocation, draft-save races, and cursor separation", () => {
  it("cold restore completed t1/s1 (first) then submit second keeps both prompts and avoids ID collision", async () => {
    const client = createScriptedHostClient();
    const t1 = makeTurn("t1", "s1");
    const submit1 = decodeCommandFrame({
      protocolVersion: 1,
      scope: WSL,
      command: { kind: "submit", turn: t1, mode: "send", text: "first", attachments: [] },
    });
    const snapshot: SessionSnapshot = {
      scope: WSL,
      resumeAfter: 3,
      capabilities: FULL_CAPS,
      records: [
        { kind: "intent", frame: submit1 },
        {
          kind: "event",
          frame: makeEvent(WSL, 2, {
            kind: "turn",
            turn: t1,
            update: { kind: "delivery", state: "acknowledged" },
          }),
        },
        {
          kind: "event",
          frame: makeEvent(WSL, 3, {
            kind: "turn",
            turn: t1,
            update: { kind: "completed", reason: "endTurn" },
          }),
        },
      ],
    };
    client.setSnapshot(WSL, snapshot);

    const controller = createLiveSessionController({
      hostClient: client,
      snapshotSource: client.snapshotSource,
      draftSaveDebounceMs: 0,
    });
    activeControllers.push(controller);
    await controller.connectSession(WSL);
    await flushMicrotasks();

    controller.setDraft(WSL, "second");
    expect(await controller.submitDraft(WSL)).toBe(true);

    const submits = client.getRecordedCommands().filter((c) => c.command.kind === "submit");
    expect(submits).toHaveLength(1);
    const secondCmd = submits[0];
    if (!secondCmd || secondCmd.command.kind !== "submit") throw new Error("Expected submit");
    expect(secondCmd.command.text).toBe("second");
    expect(secondCmd.command.turn.turnId).not.toBe("t1");
    expect(secondCmd.command.turn.submissionId).not.toBe("s1");
    expect(controller.getSessionState(WSL).turns.map((t) => t.prompt)).toEqual(["first", "second"]);
  });

  it("avoids ID collisions across controller recreation and partial history for send, queue, and steer", async () => {
    const client = createScriptedHostClient();
    const controllerA = createLiveSessionController({
      hostClient: client,
      snapshotSource: client.snapshotSource,
      draftSaveDebounceMs: 0,
    });
    activeControllers.push(controllerA);
    await controllerA.connectSession(WSL, { capabilities: FULL_CAPS });
    client.enqueueEvent(makeEvent(WSL, 1, { kind: "ready", capabilities: FULL_CAPS, model: null }));
    await flushMicrotasks();
    controllerA.setDraft(WSL, "from-A");
    expect(await controllerA.submitDraft(WSL)).toBe(true);
    const submitA = client.getRecordedCommands().find((c) => c.command.kind === "submit");
    if (!submitA || submitA.command.kind !== "submit") throw new Error("Expected A submit");
    controllerA.dispose();

    // Fresh controller B with NO snapshot (partial/omitted history) must not reuse A's IDs.
    client.clearRecordedCommands();
    const controllerB = createLiveSessionController({
      hostClient: client,
      snapshotSource: client.snapshotSource,
      draftSaveDebounceMs: 0,
    });
    activeControllers.push(controllerB);
    await controllerB.connectSession(WSL, { capabilities: FULL_CAPS });
    client.enqueueEvent(makeEvent(WSL, 1, { kind: "ready", capabilities: FULL_CAPS, model: null }));
    await flushMicrotasks();
    controllerB.setDraft(WSL, "from-B");
    expect(await controllerB.submitDraft(WSL)).toBe(true);
    const submitB = client.getRecordedCommands().find((c) => c.command.kind === "submit");
    if (!submitB || submitB.command.kind !== "submit") throw new Error("Expected B submit");
    expect(submitB.command.turn.turnId).not.toBe(submitA.command.turn.turnId);
    expect(submitB.command.turn.submissionId).not.toBe(submitA.command.turn.submissionId);

    // Steer reuses ONLY active turnId and allocates a brand-new submissionId.
    controllerB.setDraft(WSL, "steer-B");
    expect(await controllerB.steerTurn(WSL)).toBe(true);
    // Queue allocates distinct turnId and submissionId.
    controllerB.setDraft(WSL, "queue-B");
    expect(await controllerB.queueFollowUp(WSL)).toBe(true);

    const bSubmits = client
      .getRecordedCommands()
      .filter(
        (
          c,
        ): c is CommandFrame & { command: Extract<CommandFrame["command"], { kind: "submit" }> } =>
          c.command.kind === "submit",
      );
    expect(bSubmits.map((c) => c.command.text)).toEqual(["from-B", "steer-B", "queue-B"]);
    const steerCmd = bSubmits[1]!.command;
    const queueCmd = bSubmits[2]!.command;
    expect(steerCmd.turn.turnId).toBe(submitB.command.turn.turnId);
    expect(steerCmd.turn.submissionId).not.toBe(submitB.command.turn.submissionId);
    expect(queueCmd.turn.turnId).not.toBe(submitB.command.turn.turnId);
    expect(queueCmd.turn.submissionId).not.toBe(submitB.command.turn.submissionId);
    expect(queueCmd.turn.submissionId).not.toBe(steerCmd.turn.submissionId);

    // Resync with partial snapshot still containing submitB, then send again without colliding.
    client.setSnapshot(WSL, {
      scope: WSL,
      resumeAfter: 2,
      capabilities: FULL_CAPS,
      records: [
        { kind: "intent", frame: submitB },
        {
          kind: "event",
          frame: makeEvent(WSL, 2, {
            kind: "turn",
            turn: submitB.command.turn,
            update: { kind: "completed", reason: "endTurn" },
          }),
        },
      ],
    });
    await controllerB.resyncSession(WSL);
    await flushMicrotasks();
    controllerB.setDraft(WSL, "after-resync");
    expect(await controllerB.submitDraft(WSL)).toBe(true);
    const afterResync = client
      .getRecordedCommands()
      .filter((c) => c.command.kind === "submit" && c.command.text === "after-resync")[0];
    if (!afterResync || afterResync.command.kind !== "submit") {
      throw new Error("Expected post-resync submit");
    }
    expect(afterResync.command.turn.turnId).not.toBe(submitB.command.turn.turnId);
    expect(afterResync.command.turn.submissionId).not.toBe(submitB.command.turn.submissionId);
    expect(controllerB.getSessionState(WSL).turns.map((t) => t.prompt)).toEqual([
      "from-B",
      "after-resync",
    ]);
  });

  it("consumes saved draft on submitted turn while preserving ambiguity for unconfirmed submit and later drafts", async () => {
    const client = createScriptedHostClient();
    const t1 = makeTurn("t1", "s1");

    // Case 1: saveDraft("first") consumed by completed submit("first") must NOT reappear as unsent.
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
            command: { kind: "saveDraft", text: "first" },
          }),
        },
        {
          kind: "intent",
          frame: decodeCommandFrame({
            protocolVersion: 1,
            scope: WSL,
            command: { kind: "submit", turn: t1, mode: "send", text: "first", attachments: [] },
          }),
        },
        {
          kind: "event",
          frame: makeEvent(WSL, 2, {
            kind: "turn",
            turn: t1,
            update: { kind: "delivery", state: "acknowledged" },
          }),
        },
        {
          kind: "event",
          frame: makeEvent(WSL, 3, {
            kind: "turn",
            turn: t1,
            update: { kind: "completed", reason: "endTurn" },
          }),
        },
      ],
    });
    const c1 = createLiveSessionController({
      hostClient: client,
      snapshotSource: client.snapshotSource,
      draftSaveDebounceMs: 0,
    });
    activeControllers.push(c1);
    await c1.connectSession(WSL);
    await flushMicrotasks();
    expect(c1.getDraftState(WSL).draft).toBe("");
    c1.dispose();

    // Case 2: unconfirmed submit after saveDraft keeps ambiguity and does NOT auto-restore draft.
    client.clearRecordedCommands();
    client.setSnapshot(WSL, {
      scope: WSL,
      resumeAfter: 1,
      capabilities: FULL_CAPS,
      records: [
        {
          kind: "intent",
          frame: decodeCommandFrame({
            protocolVersion: 1,
            scope: WSL,
            command: { kind: "saveDraft", text: "risky" },
          }),
        },
        {
          kind: "intent",
          frame: decodeCommandFrame({
            protocolVersion: 1,
            scope: WSL,
            command: { kind: "submit", turn: t1, mode: "send", text: "risky", attachments: [] },
          }),
        },
      ],
    });
    const c2 = createLiveSessionController({
      hostClient: client,
      snapshotSource: client.snapshotSource,
      draftSaveDebounceMs: 0,
    });
    activeControllers.push(c2);
    await c2.connectSession(WSL);
    await flushMicrotasks();
    expect(c2.getDraftState(WSL).draft).toBe("");
    expect(c2.getSessionState(WSL).turns[0]?.status).toBe("uncertain_delivery");
    expect(c2.getSessionState(WSL).notice).toMatchObject({
      kind: "uncertain_delivery",
      messageText: "risky",
    });
    expect(
      client
        .getRecordedCommands()
        .filter((c) => c.command.kind === "submit" || c.command.kind === "permission"),
    ).toHaveLength(0);
    c2.dispose();

    // Case 3: later saveDraft after unconfirmed submit preserves both ambiguity and later draft.
    client.setSnapshot(WSL, {
      scope: WSL,
      resumeAfter: 1,
      capabilities: FULL_CAPS,
      records: [
        {
          kind: "intent",
          frame: decodeCommandFrame({
            protocolVersion: 1,
            scope: WSL,
            command: { kind: "saveDraft", text: "risky" },
          }),
        },
        {
          kind: "intent",
          frame: decodeCommandFrame({
            protocolVersion: 1,
            scope: WSL,
            command: { kind: "submit", turn: t1, mode: "send", text: "risky", attachments: [] },
          }),
        },
        {
          kind: "intent",
          frame: decodeCommandFrame({
            protocolVersion: 1,
            scope: WSL,
            command: { kind: "saveDraft", text: "later" },
          }),
        },
      ],
    });
    const c3 = createLiveSessionController({
      hostClient: client,
      snapshotSource: client.snapshotSource,
      draftSaveDebounceMs: 0,
    });
    activeControllers.push(c3);
    await c3.connectSession(WSL);
    await flushMicrotasks();
    expect(c3.getDraftState(WSL).draft).toBe("later");
    expect(c3.getSessionState(WSL).notice).toMatchObject({
      kind: "uncertain_delivery",
      messageText: "risky",
    });
  });

  it("serializes delayed saveDraft against submit and newer edits without redundant saves", async () => {
    const client = createScriptedHostClient();
    const controller = createLiveSessionController({
      hostClient: client,
      snapshotSource: client.snapshotSource,
      draftSaveDebounceMs: 0,
    });
    activeControllers.push(controller);
    await controller.connectSession(WSL, { capabilities: FULL_CAPS });
    client.enqueueEvent(makeEvent(WSL, 1, { kind: "ready", capabilities: FULL_CAPS, model: null }));
    await flushMicrotasks();

    // Untouched empty session sends 0 saveDraft commands.
    await controller.flushDraft(WSL);
    expect(client.getRecordedCommands().filter((c) => c.command.kind === "saveDraft")).toHaveLength(
      0,
    );

    // Reverting back to already-saved text sends 0 extra saveDraft commands.
    controller.setDraft(WSL, "a");
    await controller.flushDraft(WSL);
    controller.setDraft(WSL, "ab");
    controller.setDraft(WSL, "a");
    await controller.flushDraft(WSL);
    expect(client.getRecordedCommands().filter((c) => c.command.kind === "saveDraft")).toHaveLength(
      1,
    );

    // Delayed saveDraft("old text") racing with submit("old text") and typing "newer edit".
    client.clearRecordedCommands();
    let releaseOldSave!: () => void;
    let firstSaveIntercepted = false;
    client.setSubmitHandler((frame) => {
      if (
        frame.command.kind === "saveDraft" &&
        frame.command.text === "old text" &&
        !firstSaveIntercepted
      ) {
        firstSaveIntercepted = true;
        return new Promise((resolve) => {
          releaseOldSave = () => resolve({ ok: true, value: undefined });
        });
      }
      return { ok: true, value: undefined };
    });

    controller.setDraft(WSL, "old text");
    const slowSave = controller.flushDraft(WSL);
    expect(await controller.submitDraft(WSL)).toBe(true);
    controller.setDraft(WSL, "newer edit");
    releaseOldSave();
    await slowSave;
    await flushMicrotasks();

    expect(controller.getDraftState(WSL).draft).toBe("newer edit");
    const savedTexts = client
      .getRecordedCommands()
      .filter((c) => c.command.kind === "saveDraft")
      .map((c) => (c.command.kind === "saveDraft" ? c.command.text : ""));
    expect(savedTexts[savedTexts.length - 1]).toBe("newer edit");

    // Complete first turn before testing second delayed saveDraft + submit clearing host draft to "".
    const firstTurn = controller.getSessionState(WSL).activeTurn;
    if (!firstTurn) throw new Error("Expected active turn");
    client.enqueueEvent(
      makeEvent(WSL, 2, {
        kind: "turn",
        turn: firstTurn,
        update: { kind: "completed", reason: "endTurn" },
      }),
    );
    await flushMicrotasks();

    // Delayed saveDraft("second text") followed by submit with empty draft clears host draft to "".
    client.clearRecordedCommands();
    let releaseSecondSave!: () => void;
    client.setSubmitHandler((frame) => {
      if (frame.command.kind === "saveDraft" && frame.command.text === "second text") {
        return new Promise((resolve) => {
          releaseSecondSave = () => resolve({ ok: true, value: undefined });
        });
      }
      return { ok: true, value: undefined };
    });
    // Already-saved "newer edit" sends zero redundant saveDraft commands.
    await controller.flushDraft(WSL);
    expect(client.getRecordedCommands().filter((c) => c.command.kind === "saveDraft")).toHaveLength(
      0,
    );
    controller.setDraft(WSL, "second text");
    const slowSave2 = controller.flushDraft(WSL);
    expect(await controller.submitDraft(WSL)).toBe(true);
    releaseSecondSave();
    await slowSave2;
    await flushMicrotasks();
    expect(controller.getDraftState(WSL).draft).toBe("");
    const clearedTexts = client
      .getRecordedCommands()
      .filter((c) => c.command.kind === "saveDraft")
      .map((c) => (c.command.kind === "saveDraft" ? c.command.text : ""));
    expect(clearedTexts[clearedTexts.length - 1]).toBe("");
  });

  it("separates durable journalOffset from attempt live event sequence across reconnects", async () => {
    const client = createScriptedHostClient();
    const t1 = makeTurn("t1", "s1");
    client.setSnapshot(WSL_A2, {
      scope: WSL, // older attempt a1
      resumeAfter: 15,
      journalOffset: 20,
      capabilities: FULL_CAPS,
      records: [
        {
          kind: "intent",
          frame: decodeCommandFrame({
            protocolVersion: 1,
            scope: WSL,
            command: { kind: "submit", turn: t1, mode: "send", text: "first", attachments: [] },
          }),
        },
        {
          kind: "event",
          frame: makeEvent(WSL, 15, {
            kind: "turn",
            turn: t1,
            update: { kind: "completed", reason: "endTurn" },
          }),
        },
        {
          kind: "event",
          frame: makeEvent(WSL, 14, {
            kind: "turn",
            turn: t1,
            update: {
              kind: "permissionRequested",
              requestId: asReq("r-hist"),
              toolCallId: "tool-h",
              action: "edit",
              target: "x.ts",
            },
          }),
        },
      ],
    });

    const controller = createLiveSessionController({
      hostClient: client,
      snapshotSource: client.snapshotSource,
      draftSaveDebounceMs: 0,
    });
    activeControllers.push(controller);
    await controller.connectSession(WSL_A2, { capabilities: FULL_CAPS });
    await flushMicrotasks();

    const state = controller.getSessionState(WSL_A2);
    expect(state.journalOffset).toBe(20);
    expect(state.lastEventSequence).toBe(0);
    expect(state.resumeCursor).toBe(15);
    // Previously connected resumable session on a new attempt uses Resume with prior cursor
    // and marks ready immediately on accepted live reattach (unit reply, no Ready event required).
    expect(client.getRecordedCommands()[0]?.command).toEqual({ kind: "resume", after: 15 });
    expect(state.connectionStatus).toBe("ready");

    // Live seq 1 on attempt a2 must be accepted cleanly (not treated as duplicate of a1's seq 15).
    client.enqueueEvent(
      makeEvent(WSL_A2, 1, { kind: "ready", capabilities: FULL_CAPS, model: null }),
    );
    await flushMicrotasks();
    expect(controller.getSessionState(WSL_A2).lastEventSequence).toBe(1);
    expect(controller.getSessionState(WSL_A2).connectionStatus).toBe("ready");

    controller.setDraft(WSL_A2, "second");
    expect(await controller.submitDraft(WSL_A2)).toBe(true);
    expect(controller.getSessionState(WSL_A2).turns.map((t) => t.prompt)).toEqual([
      "first",
      "second",
    ]);
  });

  it("marks ready on accepted live resume with no Ready event, polls from 0, and stays Resume on second reload without intervening frames", async () => {
    const client = createScriptedHostClient();
    const t1 = makeTurn("t1", "s1");
    const snapshot: SessionSnapshot = {
      scope: WSL,
      resumeAfter: 9,
      capabilities: FULL_CAPS,
      records: [
        {
          kind: "intent",
          frame: decodeCommandFrame({
            protocolVersion: 1,
            scope: WSL,
            command: { kind: "submit", turn: t1, mode: "send", text: "first", attachments: [] },
          }),
        },
        {
          kind: "event",
          frame: makeEvent(WSL, 9, {
            kind: "turn",
            turn: t1,
            update: { kind: "completed", reason: "endTurn" },
          }),
        },
      ],
    };
    client.setSnapshot(WSL_A2, snapshot);
    client.setSnapshot(WSL_A3, snapshot);

    const controller = createLiveSessionController({
      hostClient: client,
      snapshotSource: client.snapshotSource,
      draftSaveDebounceMs: 0,
    });
    activeControllers.push(controller);

    // Reload #1 (a2): live reattach returns unit with NO Ready event.
    await controller.connectSession(WSL_A2, { capabilities: FULL_CAPS });
    await flushMicrotasks();
    expect(client.getRecordedCommands()).toHaveLength(1);
    expect(client.getRecordedCommands()[0]?.command).toEqual({ kind: "resume", after: 9 });
    expect(controller.getSessionState(WSL_A2).connectionStatus).toBe("ready");
    expect(controller.getSessionState(WSL_A2).lastEventSequence).toBe(0);
    expect(client.getPendingWaiterCount(WSL_A2)).toBe(1);

    // Reload #2 (a3) with ZERO intervening live frames on a2: must still send Resume(9), never Start.
    client.clearRecordedCommands();
    await controller.connectSession(WSL_A3, { capabilities: FULL_CAPS });
    await flushMicrotasks();
    expect(client.getRecordedCommands()).toHaveLength(1);
    expect(client.getRecordedCommands()[0]?.command).toEqual({ kind: "resume", after: 9 });
    expect(controller.getSessionState(WSL_A3).connectionStatus).toBe("ready");
    expect(controller.getSessionState(WSL_A3).lastEventSequence).toBe(0);

    // Submitting a new turn on a3 after live reattach accepts seq 1 on a3 cleanly.
    controller.setDraft(WSL_A3, "after-reattach");
    expect(await controller.submitDraft(WSL_A3)).toBe(true);
    const sent = client.getRecordedCommands().find((c) => c.command.kind === "submit");
    if (!sent || sent.command.kind !== "submit") throw new Error("Expected submit on a3");
    client.enqueueEvent(
      makeEvent(WSL_A3, 1, {
        kind: "turn",
        turn: sent.command.turn,
        update: { kind: "completed", reason: "endTurn" },
      }),
    );
    await flushMicrotasks();
    expect(controller.getSessionState(WSL_A3).lastEventSequence).toBe(1);
    expect(controller.getSessionState(WSL_A3).turns.map((t) => t.prompt)).toEqual([
      "first",
      "after-reattach",
    ]);
  });

  const submitIntent = (turn: TurnRef, text: string) => ({
    kind: "intent" as const,
    frame: decodeCommandFrame({
      protocolVersion: 1,
      scope: WSL,
      command: { kind: "submit", turn, mode: "send", text, attachments: [] },
    }),
  });

  it("never falls back to Start or replays when Resume is rejected", async () => {
    const client = createScriptedHostClient();
    const unconfirmed = makeTurn("t-unconf", "s-unconf");
    client.setSnapshot(WSL_A2, {
      scope: WSL,
      resumeAfter: 7,
      capabilities: FULL_CAPS,
      records: [submitIntent(unconfirmed, "do not replay")],
    });
    client.setSubmitHandler((frame) =>
      frame.command.kind === "resume"
        ? { ok: false, error: "conflict" }
        : { ok: true, value: undefined },
    );
    const controller = createLiveSessionController({
      hostClient: client,
      snapshotSource: client.snapshotSource,
      draftSaveDebounceMs: 0,
    });
    activeControllers.push(controller);

    await controller.connectSession(WSL_A2, { capabilities: FULL_CAPS });
    await flushMicrotasks();
    expect(client.getRecordedCommands().map((c) => c.command)).toEqual([
      { kind: "resume", after: 7 },
    ]);
    expect(controller.getSessionState(WSL_A2).connectionStatus).toBe("disconnected");
    expect(controller.getSessionState(WSL_A2).sessionError).toBe("conflict");
  });

  it("resumes with after 0 after Start succeeds even before Ready arrives", async () => {
    const client = createScriptedHostClient();
    client.setSnapshot(WSL_A2, {
      scope: WSL,
      resumeAfter: 0,
      capabilities: FULL_CAPS,
      records: [
        {
          kind: "intent",
          frame: decodeCommandFrame({
            protocolVersion: 1,
            scope: WSL,
            command: { kind: "start", model: null, mcpServers: [] },
          }),
        },
      ],
    });
    const controller = createLiveSessionController({
      hostClient: client,
      snapshotSource: client.snapshotSource,
      draftSaveDebounceMs: 0,
    });
    activeControllers.push(controller);

    await controller.connectSession(WSL_A2, { capabilities: FULL_CAPS });
    await flushMicrotasks();
    expect(client.getRecordedCommands().map((c) => c.command)).toEqual([
      { kind: "resume", after: 0 },
    ]);
    expect(controller.getSessionState(WSL_A2).connectionStatus).toBe("ready");
  });

  it("reconciles exact unconfirmed turn after reload via late ack or direct text without resending or reopening sealed turns", async () => {
    for (const startWithAck of [true, false]) {
      const client = createScriptedHostClient();
      const completedTurn = makeTurn("t-done", "s-done");
      const unconfirmedTurn = makeTurn("t-unconf", "s-unconf");
      client.setSnapshot(WSL_A2, {
        scope: WSL,
        resumeAfter: 3,
        capabilities: FULL_CAPS,
        records: [
          submitIntent(completedTurn, "done"),
          {
            kind: "event",
            frame: makeEvent(WSL, 2, {
              kind: "turn",
              turn: completedTurn,
              update: { kind: "completed", reason: "endTurn" },
            }),
          },
          submitIntent(unconfirmedTurn, "pending"),
        ],
      });
      const controller = createLiveSessionController({
        hostClient: client,
        snapshotSource: client.snapshotSource,
        draftSaveDebounceMs: 0,
      });
      activeControllers.push(controller);

      await controller.connectSession(WSL_A2, { capabilities: FULL_CAPS });
      await flushMicrotasks();
      expect(controller.getSessionState(WSL_A2).turns[1]?.status).toBe("uncertain_delivery");
      expect(controller.getSessionState(WSL_A2).turns[1]?.sealed).toBe(true);

      let seq = 1;
      if (startWithAck) {
        client.enqueueEvent(
          makeEvent(WSL_A2, seq++, {
            kind: "turn",
            turn: unconfirmedTurn,
            update: { kind: "delivery", state: "acknowledged" },
          }),
        );
      }
      client.enqueueEvent(
        makeEvent(WSL_A2, seq++, {
          kind: "turn",
          turn: unconfirmedTurn,
          update: { kind: "text", delta: "continued" },
        }),
      );
      client.enqueueEvent(
        makeEvent(WSL_A2, seq++, {
          kind: "turn",
          turn: unconfirmedTurn,
          update: { kind: "completed", reason: "endTurn" },
        }),
      );
      client.enqueueEvent(
        makeEvent(WSL_A2, seq++, {
          kind: "turn",
          turn: completedTurn,
          update: { kind: "text", delta: "should-reject" },
        }),
      );
      await flushMicrotasks();

      const st = controller.getSessionState(WSL_A2);
      expect(client.getRecordedCommands().map((c) => c.command)).toEqual([
        { kind: "resume", after: 3 },
      ]);
      expect(st.turns[0]?.text).toBe("");
      expect(st.turns[0]?.sealed).toBe(true);
      expect(st.turns[1]?.text).toBe("continued");
      expect(st.turns[1]?.delivery).toBe("acknowledged");
      expect(st.turns[1]?.status).toBe("completed");
      expect(st.turns[1]?.sealed).toBe(true);
      expect(st.rejectedEventCount).toBe(1);
    }
  });
});
