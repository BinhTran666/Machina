import { afterEach, describe, expect, it } from "vitest";
import type {
  AttachmentId,
  Capabilities,
  EventFrame,
  RequestId,
  SessionScope,
  SubmissionId,
  TurnId,
  TurnRef,
} from "../../../../../src/bindings/bindings";
import {
  createLiveChatStore,
  reduceLiveChatStore,
  selectConversationDraft,
  selectLiveSessionState,
  validateLiveSubmit,
} from "../../../../../src/features/chat/interaction/live-session-reducer";
import { createLiveSessionController } from "../../../../../src/features/chat/interaction/live-session-transport";
import type { SessionSnapshot } from "../../../../../src/features/chat/interaction/live-session-types";
import { createScriptedHostClient } from "../../../../../src/features/chat/interaction/scripted-host-client";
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
const WIN = decodeSessionScope({ ...BASE, host: { kind: "windows" } });
const WSL = decodeSessionScope({ ...BASE, host: { kind: "wsl", distro: "Ubuntu" } });
const WSL_A2 = decodeSessionScope({ ...WSL, attemptId: "a2" });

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
const asAtt = (value: string): AttachmentId =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test helper creates valid wire IDs
  value as AttachmentId;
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

function setup(withSnapshot = true) {
  const client = createScriptedHostClient();
  const controller = createLiveSessionController({
    hostClient: client,
    ...(withSnapshot ? { snapshotSource: client.snapshotSource } : {}),
    draftSaveDebounceMs: 0,
  });
  activeControllers.push(controller);
  return { client, controller };
}

describe("live session delivery, reconciliation, and queue preservation", () => {
  it("Finding 1: creates queued turn metadata before acknowledgment removes queue entry and preserves it on failure", () => {
    const t1 = makeTurn("tq1", "sq1");
    const att = asAtt("spec.md");
    let base = createLiveChatStore();
    base = reduceLiveChatStore(base, {
      type: "apply_event_frame",
      scope: WIN,
      frame: makeEvent(WIN, 1, { kind: "ready", capabilities: FULL_CAPS, model: null }),
    });
    base = reduceLiveChatStore(base, {
      type: "enqueue_follow_up",
      scope: WIN,
      id: "q1",
      text: "Queued prompt",
      attachments: [att],
      clearDraft: true,
    });
    base = reduceLiveChatStore(base, {
      type: "mark_queue_item_submitting",
      scope: WIN,
      id: "q1",
      turn: t1,
    });

    const acked = reduceLiveChatStore(base, {
      type: "apply_event_frame",
      scope: WIN,
      frame: makeEvent(WIN, 2, {
        kind: "turn",
        turn: t1,
        update: { kind: "delivery", state: "acknowledged" },
      }),
    });
    const ackedState = selectLiveSessionState(acked, WIN);
    expect(ackedState.queuedFollowUps).toHaveLength(0);
    expect(ackedState.turns[0]).toMatchObject({
      prompt: "Queued prompt",
      attachments: ["spec.md"],
      mode: "queue",
      delivery: "acknowledged",
      status: "streaming",
    });

    const notSent = reduceLiveChatStore(base, {
      type: "apply_event_frame",
      scope: WIN,
      frame: makeEvent(WIN, 2, {
        kind: "turn",
        turn: t1,
        update: { kind: "delivery", state: "notSent" },
      }),
    });
    const notSentState = selectLiveSessionState(notSent, WIN);
    expect(notSentState.turns[0]).toMatchObject({
      prompt: "Queued prompt",
      attachments: ["spec.md"],
      mode: "queue",
      status: "failed",
      sealed: true,
    });
    expect(notSentState.notice).toMatchObject({
      kind: "known_failure",
      messageText: "Queued prompt",
      attachments: ["spec.md"],
    });
    expect(selectConversationDraft(notSent, WIN).draft).toBe("Queued prompt");

    const timedOut = reduceLiveChatStore(base, {
      type: "queue_item_submit_failed",
      scope: WIN,
      id: "q1",
      turn: t1,
      error: "timeout",
    });
    const timedOutState = selectLiveSessionState(timedOut, WIN);
    expect(timedOutState.turns[0]).toMatchObject({
      prompt: "Queued prompt",
      attachments: ["spec.md"],
      mode: "queue",
      status: "uncertain_delivery",
      delivery: "unconfirmed",
      sealed: false,
    });
    expect(timedOutState.notice).toMatchObject({
      kind: "uncertain_delivery",
      messageText: "Queued prompt",
    });
  });

  it("Finding 2: ignores delayed timeout failure after provider evidence already completed the turn", async () => {
    const { client, controller } = setup();
    await controller.connectSession(WIN, { capabilities: FULL_CAPS });
    client.enqueueEvent(makeEvent(WIN, 1, { kind: "ready", capabilities: FULL_CAPS, model: null }));
    await flushMicrotasks();

    let resolveSubmit!: (res: { ok: false; error: "timeout" }) => void;
    client.setSubmitHandler((frame) =>
      frame.command.kind === "submit"
        ? new Promise((resolve) => {
            resolveSubmit = resolve;
          })
        : { ok: true, value: undefined },
    );

    controller.setDraft(WIN, "Primary");
    const submitPromise = controller.submitDraft(WIN);
    await flushMicrotasks();
    const submitted = client.getRecordedCommands().find((c) => c.command.kind === "submit");
    if (!submitted || submitted.command.kind !== "submit") throw new Error("Expected submit");
    const turn = submitted.command.turn;

    client.enqueueEvent(
      makeEvent(WIN, 2, {
        kind: "turn",
        turn,
        update: { kind: "delivery", state: "acknowledged" },
      }),
    );
    client.enqueueEvent(
      makeEvent(WIN, 3, { kind: "turn", turn, update: { kind: "text", delta: "Answer text" } }),
    );
    client.enqueueEvent(
      makeEvent(WIN, 4, { kind: "turn", turn, update: { kind: "completed", reason: "endTurn" } }),
    );
    await flushMicrotasks();

    resolveSubmit({ ok: false, error: "timeout" });
    await submitPromise;
    await flushMicrotasks();

    const state = controller.getSessionState(WIN);
    expect(state.turns[0]).toMatchObject({
      status: "completed",
      delivery: "acknowledged",
      sealed: true,
      error: null,
      text: "Answer text",
    });
    expect(state.notice.kind).toBe("none");
    expect(state.queuePaused).toBe(false);

    // Delayed queue_item_submit_failed after completion must also be ignored.
    let resolveQueueSubmit!: (res: { ok: false; error: "timeout" }) => void;
    client.setSubmitHandler((frame) =>
      frame.command.kind === "submit" && frame.command.mode === "queue"
        ? new Promise((resolve) => {
            resolveQueueSubmit = resolve;
          })
        : { ok: true, value: undefined },
    );
    controller.setDraft(WIN, "Queued work");
    const queuePromise = controller.queueFollowUp(WIN);
    await flushMicrotasks();
    const queuedCmd = client
      .getRecordedCommands()
      .find((c) => c.command.kind === "submit" && c.command.mode === "queue");
    if (!queuedCmd || queuedCmd.command.kind !== "submit") throw new Error("Expected queue submit");
    const qTurn = queuedCmd.command.turn;
    client.enqueueEvent(
      makeEvent(WIN, 5, {
        kind: "turn",
        turn: qTurn,
        update: { kind: "delivery", state: "acknowledged" },
      }),
    );
    client.enqueueEvent(
      makeEvent(WIN, 6, {
        kind: "turn",
        turn: qTurn,
        update: { kind: "text", delta: "Queued ok" },
      }),
    );
    client.enqueueEvent(
      makeEvent(WIN, 7, {
        kind: "turn",
        turn: qTurn,
        update: { kind: "completed", reason: "endTurn" },
      }),
    );
    await flushMicrotasks();

    resolveQueueSubmit({ ok: false, error: "timeout" });
    await queuePromise;
    await flushMicrotasks();

    const afterQueue = controller.getSessionState(WIN);
    expect(afterQueue.turns[1]).toMatchObject({
      status: "completed",
      delivery: "acknowledged",
      sealed: true,
      error: null,
      text: "Queued ok",
    });
    expect(afterQueue.notice.kind).toBe("none");
    expect(afterQueue.queuePaused).toBe(false);
  });

  it("Finding 3: preserves turn: null follow-ups paused across reconnect without replaying submitted items", async () => {
    for (const withOlderSnapshot of [false, true] as const) {
      const { client, controller } = setup();
      await controller.connectSession(WSL, { capabilities: FULL_CAPS });
      client.enqueueEvent(
        makeEvent(WSL, 1, { kind: "ready", capabilities: FULL_CAPS, model: null }),
      );
      await flushMicrotasks();

      controller.setDraft(WSL, "Primary");
      expect(await controller.submitDraft(WSL)).toBe(true);
      const primary = client.getRecordedCommands().find((c) => c.command.kind === "submit");
      if (!primary || primary.command.kind !== "submit") throw new Error("Expected primary submit");

      controller.setDraft(WSL, "Ambiguous queued");
      expect(await controller.queueFollowUp(WSL)).toBe(true);
      controller.setDraft(WSL, "Unsent queued");
      expect(await controller.queueFollowUp(WSL, [asAtt("spec.md")])).toBe(true);

      const unsentId = controller
        .getSessionState(WSL)
        .queuedFollowUps.find((item) => item.turn === null)?.id;
      if (!unsentId) throw new Error("Expected unsent queued item");

      if (withOlderSnapshot) {
        client.setSnapshot(WSL_A2, {
          scope: WSL,
          resumeAfter: 1,
          capabilities: FULL_CAPS,
          records: [{ kind: "intent", frame: primary }],
        });
      }
      client.clearRecordedCommands();

      await controller.connectSession(WSL_A2, { capabilities: FULL_CAPS });
      client.enqueueEvent(
        makeEvent(WSL_A2, 1, { kind: "ready", capabilities: FULL_CAPS, model: null }),
      );
      await flushMicrotasks();

      const a2State = controller.getSessionState(WSL_A2);
      expect(a2State.queuePaused).toBe(true);
      expect(
        a2State.queuedFollowUps.map((i) => ({
          id: i.id,
          text: i.text,
          turn: i.turn,
          status: i.status,
          attachments: i.attachments,
        })),
      ).toEqual([
        {
          id: unsentId,
          text: "Unsent queued",
          turn: null,
          status: "paused",
          attachments: ["spec.md"],
        },
      ]);
      expect(controller.getSessionState(WSL).queuedFollowUps.every((i) => i.turn !== null)).toBe(
        true,
      );
      expect(client.getRecordedCommands().filter((c) => c.command.kind === "submit")).toHaveLength(
        0,
      );

      if (withOlderSnapshot) {
        controller.restoreQueuedFollowUp(WSL_A2, unsentId);
        expect(controller.getDraftState(WSL_A2).draft).toBe("Unsent queued");
      } else {
        await controller.resumeQueue(WSL_A2);
        await flushMicrotasks();
        const replayed = client.getRecordedCommands().filter((c) => c.command.kind === "submit");
        expect(replayed).toHaveLength(1);
        expect(replayed[0]?.command.kind === "submit" ? replayed[0].command.text : "").toBe(
          "Unsent queued",
        );
      }
      controller.dispose();
    }
  });

  it("Finding 4: preserves paused unsent follow-ups across same-attempt snapshot resync", () => {
    const t1 = makeTurn("t1", "s1");
    let store = createLiveChatStore();
    store = reduceLiveChatStore(store, {
      type: "apply_event_frame",
      scope: WIN,
      frame: makeEvent(WIN, 1, { kind: "ready", capabilities: FULL_CAPS, model: null }),
    });
    store = reduceLiveChatStore(store, {
      type: "enqueue_follow_up",
      scope: WIN,
      id: "q-ambig",
      text: "Already sent",
      attachments: [],
      clearDraft: true,
    });
    store = reduceLiveChatStore(store, {
      type: "mark_queue_item_submitting",
      scope: WIN,
      id: "q-ambig",
      turn: t1,
    });
    store = reduceLiveChatStore(store, {
      type: "enqueue_follow_up",
      scope: WIN,
      id: "q-unsent",
      text: "Never sent",
      attachments: [asAtt("note.txt")],
      clearDraft: true,
    });
    store = reduceLiveChatStore(store, {
      type: "pause_queue",
      scope: WIN,
      reason: "Paused by user",
    });

    const snapshot: SessionSnapshot = {
      scope: WIN,
      resumeAfter: 2,
      capabilities: FULL_CAPS,
      records: [
        {
          kind: "intent",
          frame: decodeCommandFrame({
            protocolVersion: 1,
            scope: WIN,
            command: {
              kind: "submit",
              turn: t1,
              mode: "queue",
              text: "Already sent",
              attachments: [],
            },
          }),
        },
        {
          kind: "event",
          frame: makeEvent(WIN, 2, {
            kind: "turn",
            turn: t1,
            update: { kind: "completed", reason: "endTurn" },
          }),
        },
      ],
    };
    const resynced = reduceLiveChatStore(store, { type: "apply_snapshot", scope: WIN, snapshot });
    const state = selectLiveSessionState(resynced, WIN);
    expect(state.queuePaused).toBe(true);
    expect(state.queuePauseReason).toBe("Paused by user");
    expect(state.queuedFollowUps).toEqual([
      {
        id: "q-unsent",
        turn: null,
        text: "Never sent",
        attachments: ["note.txt"],
        status: "paused",
        error: null,
      },
    ]);
  });

  it("Finding 5: reconciles provisional timeout turn on later current-attempt events while keeping completed turns sealed", async () => {
    const { client, controller } = setup(false);
    await controller.connectSession(WIN, { capabilities: FULL_CAPS });
    client.enqueueEvent(makeEvent(WIN, 1, { kind: "ready", capabilities: FULL_CAPS, model: null }));
    await flushMicrotasks();

    client.setSubmitHandler((frame) =>
      frame.command.kind === "submit"
        ? { ok: false, error: "timeout" }
        : { ok: true, value: undefined },
    );
    controller.setDraft(WIN, "Uncertain turn");
    expect(await controller.submitDraft(WIN)).toBe(false);

    const submitted = client.getRecordedCommands().find((c) => c.command.kind === "submit");
    if (!submitted || submitted.command.kind !== "submit") throw new Error("Expected submit");
    const turn = submitted.command.turn;
    expect(controller.getSessionState(WIN).turns[0]).toMatchObject({
      status: "uncertain_delivery",
      delivery: "unconfirmed",
      sealed: false,
    });

    client.enqueueEvent(
      makeEvent(WIN, 2, {
        kind: "turn",
        turn,
        update: { kind: "delivery", state: "acknowledged" },
      }),
    );
    client.enqueueEvent(
      makeEvent(WIN, 3, {
        kind: "turn",
        turn,
        update: { kind: "text", delta: "Recovered reply" },
      }),
    );
    client.enqueueEvent(
      makeEvent(WIN, 4, { kind: "turn", turn, update: { kind: "completed", reason: "endTurn" } }),
    );
    await flushMicrotasks();

    const reconciled = controller.getSessionState(WIN);
    expect(reconciled.rejectedEventCount).toBe(0);
    expect(reconciled.notice.kind).toBe("none");
    expect(reconciled.turns[0]).toMatchObject({
      status: "completed",
      delivery: "acknowledged",
      text: "Recovered reply",
      sealed: true,
      error: null,
    });
    expect(client.getRecordedCommands().filter((c) => c.command.kind === "submit")).toHaveLength(1);

    client.enqueueEvent(
      makeEvent(WIN, 5, { kind: "turn", turn, update: { kind: "text", delta: "LATE" } }),
    );
    await flushMicrotasks();
    expect(controller.getSessionState(WIN).rejectedEventCount).toBe(1);
    expect(controller.getSessionState(WIN).turns[0]?.text).toBe("Recovered reply");
  });

  it("Finding 6: activates queued acknowledgment and live continuation after snapshot replay without reviving historical approvals", async () => {
    const { client, controller } = setup();
    await controller.connectSession(WIN, { capabilities: FULL_CAPS });
    client.enqueueEvent(makeEvent(WIN, 1, { kind: "ready", capabilities: FULL_CAPS, model: null }));
    await flushMicrotasks();

    controller.setDraft(WIN, "First");
    expect(await controller.submitDraft(WIN)).toBe(true);
    const first = client.getRecordedCommands().find((c) => c.command.kind === "submit");
    if (!first || first.command.kind !== "submit") throw new Error("Expected first submit");

    controller.setDraft(WIN, "Queued second");
    expect(await controller.queueFollowUp(WIN)).toBe(true);
    const second = client
      .getRecordedCommands()
      .find((c) => c.command.kind === "submit" && c.command.mode === "queue");
    if (!second || second.command.kind !== "submit") throw new Error("Expected queue submit");
    const qTurn = second.command.turn;

    client.enqueueEvent(
      makeEvent(WIN, 2, {
        kind: "turn",
        turn: first.command.turn,
        update: { kind: "completed", reason: "endTurn" },
      }),
    );
    client.enqueueEvent(
      makeEvent(WIN, 3, {
        kind: "turn",
        turn: qTurn,
        update: { kind: "delivery", state: "acknowledged" },
      }),
    );
    await flushMicrotasks();

    expect(controller.getSessionState(WIN).activeTurn).toEqual(qTurn);
    expect(validateLiveSubmit(controller.getSessionState(WIN), "send", "Blocked", []).ok).toBe(
      false,
    );
    controller.setDraft(WIN, "Steer queued");
    expect(await controller.steerTurn(WIN)).toBe(true);
    expect(await controller.stopTurn(WIN)).toBe(true);
    controller.dispose();

    // Part (b): snapshot replay of unfinished acknowledged turn with historical permission.
    const replaySetup = setup();
    const tHist = makeTurn("t-hist", "s-hist");
    replaySetup.client.setSnapshot(WIN, {
      scope: WIN,
      resumeAfter: 3,
      capabilities: FULL_CAPS,
      records: [
        {
          kind: "intent",
          frame: decodeCommandFrame({
            protocolVersion: 1,
            scope: WIN,
            command: {
              kind: "submit",
              turn: tHist,
              mode: "send",
              text: "Resumed",
              attachments: [],
            },
          }),
        },
        {
          kind: "event",
          frame: makeEvent(WIN, 2, {
            kind: "turn",
            turn: tHist,
            update: { kind: "delivery", state: "acknowledged" },
          }),
        },
        {
          kind: "event",
          frame: makeEvent(WIN, 3, {
            kind: "turn",
            turn: tHist,
            update: {
              kind: "permissionRequested",
              requestId: asReq("r-hist"),
              toolCallId: "tool-1",
              action: "edit",
              target: "note.txt",
            },
          }),
        },
      ],
    });
    await replaySetup.controller.connectSession(WIN, { capabilities: FULL_CAPS });
    await flushMicrotasks();
    expect(replaySetup.controller.getSessionState(WIN).activeTurn).toBeNull();
    expect(replaySetup.controller.getSessionState(WIN).pending).toBeNull();
    expect(replaySetup.controller.getSessionState(WIN).turns[0]?.receipts[0]?.status).toBe(
      "expired",
    );

    replaySetup.client.enqueueEvent(
      makeEvent(WIN, 4, {
        kind: "turn",
        turn: tHist,
        update: { kind: "text", delta: "Continuing..." },
      }),
    );
    await flushMicrotasks();
    const continued = replaySetup.controller.getSessionState(WIN);
    expect(continued.activeTurn).toEqual(tHist);
    expect(continued.pending).toBeNull();
    expect(validateLiveSubmit(continued, "send", "Blocked", []).ok).toBe(false);
    replaySetup.controller.setDraft(WIN, "Steer continued");
    expect(await replaySetup.controller.steerTurn(WIN)).toBe(true);
    expect(await replaySetup.controller.stopTurn(WIN)).toBe(true);
  });
});
