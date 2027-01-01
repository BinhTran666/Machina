import { afterEach, describe, expect, it, vi } from "vitest";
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
import { createDraftSaver } from "../../../../../src/features/chat/interaction/live-draft-saver";
import {
  createLiveChatStore,
  reduceLiveChatStore,
  selectConversationDraft,
  selectLiveSessionState,
  validateLiveModelChange,
  validateLiveSubmit,
} from "../../../../../src/features/chat/interaction/live-session-reducer";
import { createLiveSessionController } from "../../../../../src/features/chat/interaction/live-session-transport";
import type { SessionSnapshot } from "../../../../../src/features/chat/interaction/live-session-types";
import { createScriptedHostClient } from "../../../../../src/features/chat/interaction/scripted-host-client";
import { decodeSessionScope, selection } from "../../../../../src/features/chat/session-codec";
import {
  decodeCommandFrame,
  decodeEventFrame,
} from "../../../../../src/features/chat/session-frames";
import { toConversationKey } from "../../../../../src/features/chat/session-identity";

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

const ELEVATED_CAPS: Capabilities = { ...FULL_CAPS, mcp: true, childWork: true };
const MIN_CAPS: Capabilities = {
  resume: false,
  queue: false,
  steer: false,
  permissions: false,
  input: false,
  attachments: false,
  mcp: false,
  modelSelection: false,
  effort: false,
  plans: false,
  context: false,
  childWork: false,
};

const makeEvent = (scope: SessionScope, sequence: number, event: unknown): EventFrame =>
  decodeEventFrame({ protocolVersion: 1, scope, sequence, event });
const makeModel = (modelId: string, effort: string | null): ModelSelection =>
  selection({ modelId, effort });
const makeTurn = (turnId: string, submissionId: string): TurnRef =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test helper creates valid wire IDs
  ({ turnId: turnId as TurnId, submissionId: submissionId as SubmissionId });
const asReq = (value: string): RequestId =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test helper creates valid wire IDs
  value as RequestId;
const asAtt = (value: string): AttachmentId =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test helper creates valid wire IDs
  value as AttachmentId;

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

function setup() {
  const client = createScriptedHostClient();
  const controller = createLiveSessionController({
    hostClient: client,
    snapshotSource: client.snapshotSource,
    draftSaveDebounceMs: 0,
  });
  activeControllers.push(controller);
  return { client, controller };
}

describe("live session guards, snapshot envelope, and supersession races", () => {
  it("1a: rejects a foreign WSL snapshot envelope requested for Windows before applying any fields or issuing commands", async () => {
    const t1 = makeTurn("t1", "s1");
    const foreignSnapshot: SessionSnapshot = {
      scope: WSL,
      resumeAfter: 9,
      journalOffset: 42,
      capabilities: ELEVATED_CAPS,
      model: makeModel("foreign-elevated", "high"),
      draft: "WSL foreign secret draft",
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
              text: "WSL turn prompt",
              attachments: [],
            },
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

    // Direct reducer check: foreign envelope must not leak draft, model, capabilities, journalOffset, or turns.
    let store = createLiveChatStore();
    store = reduceLiveChatStore(store, {
      type: "ensure_session",
      scope: WIN,
      connectionStatus: "connecting",
      capabilities: MIN_CAPS,
      model: null,
    });
    store = reduceLiveChatStore(store, {
      type: "apply_snapshot",
      scope: WIN,
      snapshot: foreignSnapshot,
    });
    const reducedWin = selectLiveSessionState(store, WIN);
    expect(reducedWin.rejectedEventCount).toBe(1);
    expect(reducedWin.capabilities).toEqual(MIN_CAPS);
    expect(reducedWin.model).toBeNull();
    expect(reducedWin.journalOffset).toBe(0);
    expect(reducedWin.lastEventSequence).toBe(0);
    expect(reducedWin.turns).toHaveLength(0);
    expect(selectConversationDraft(store, WIN).draft).toBe("");

    // Controller check: loadValidatedSnapshot must reject before issuing start/resume commands.
    const { client, controller } = setup();
    client.setSnapshot(WIN, foreignSnapshot);
    await controller.connectSession(WIN, { capabilities: MIN_CAPS, model: null });
    await flushMicrotasks();

    const winState = controller.getSessionState(WIN);
    expect(winState.rejectedEventCount).toBe(1);
    expect(winState.capabilities).toEqual(MIN_CAPS);
    expect(winState.model).toBeNull();
    expect(winState.journalOffset).toBe(0);
    expect(winState.lastEventSequence).toBe(0);
    expect(winState.turns).toHaveLength(0);
    expect(controller.getDraftState(WIN).draft).toBe("");
    expect(client.getRecordedCommands()).toHaveLength(0);
  });

  it("1b: preserves legitimate same-conversation history from an older attempt without adopting its cursor or reviving decisions", async () => {
    const { client, controller } = setup();
    const t1 = makeTurn("t1", "s1");
    client.setSnapshot(WSL_A2, {
      scope: WSL,
      resumeAfter: 11,
      journalOffset: 24,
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
              text: "older attempt prompt",
              attachments: [],
            },
          }),
        },
        {
          kind: "event",
          frame: makeEvent(WSL, 10, {
            kind: "turn",
            turn: t1,
            update: {
              kind: "permissionRequested",
              requestId: asReq("r-old-perm"),
              toolCallId: "tool-old",
              action: "edit",
              target: "old.ts",
            },
          }),
        },
        {
          kind: "event",
          frame: makeEvent(WSL, 11, {
            kind: "turn",
            turn: t1,
            update: { kind: "completed", reason: "endTurn" },
          }),
        },
      ],
    });

    await controller.connectSession(WSL_A2, { capabilities: FULL_CAPS });
    await flushMicrotasks();

    const state = controller.getSessionState(WSL_A2);
    expect(state.turns.map((t) => t.prompt)).toEqual(["older attempt prompt"]);
    expect(state.journalOffset).toBe(24);
    expect(state.lastEventSequence).toBe(0);
    expect(state.resumeCursor).toBe(11);
    expect(state.pending).toBeNull();
    expect(state.turns[0]?.receipts[0]?.status).toBe("expired");
    expect(controller.getChatView(WSL_A2).pending).toBeNull();
    // Resumable conversation on a new attempt sends Resume with prior cursor (polling a2 from 0).
    expect(client.getRecordedCommands()[0]?.command).toEqual({ kind: "resume", after: 11 });
    expect(state.connectionStatus).toBe("ready");
  });

  it("2a: delayed reply failure for superseded R1 preserves R2 and allows exactly one R2 reply", async () => {
    for (const errorCode of ["unavailable", "timeout"] as const) {
      const { client, controller } = setup();
      await controller.connectSession(WSL, { capabilities: FULL_CAPS });
      client.enqueueEvent(
        makeEvent(WSL, 1, { kind: "ready", capabilities: FULL_CAPS, model: null }),
      );
      await flushMicrotasks();

      controller.setDraft(WSL, "Approval turn");
      expect(await controller.submitDraft(WSL)).toBe(true);
      const submitCmd = client.getRecordedCommands().find((c) => c.command.kind === "submit");
      if (!submitCmd || submitCmd.command.kind !== "submit") throw new Error("Expected submit");
      const turn = submitCmd.command.turn;

      client.enqueueEvent(
        makeEvent(WSL, 2, {
          kind: "turn",
          turn,
          update: {
            kind: "permissionRequested",
            requestId: asReq("r1"),
            toolCallId: "tool-1",
            action: "edit",
            target: "one.ts",
          },
        }),
      );
      await flushMicrotasks();

      let failR1!: () => void;
      client.setSubmitHandler((frame) => {
        if (frame.command.kind === "permission" && frame.command.requestId === "r1") {
          return new Promise((resolve) => {
            failR1 = () => resolve({ ok: false, error: errorCode });
          });
        }
        return { ok: true, value: undefined };
      });

      const replyR1 = {
        scope: WSL,
        command: {
          kind: "permission" as const,
          turn,
          requestId: asReq("r1"),
          decision: "allowOnce" as const,
        },
      };
      const pendingR1 = controller.replyToPending(WSL, replyR1);
      await flushMicrotasks();

      // Supersede R1 with R2 while R1 reply is still in flight.
      client.enqueueEvent(
        makeEvent(WSL, 3, {
          kind: "turn",
          turn,
          update: {
            kind: "permissionRequested",
            requestId: asReq("r2"),
            toolCallId: "tool-2",
            action: "edit",
            target: "two.ts",
          },
        }),
      );
      await flushMicrotasks();
      expect(controller.getSessionState(WSL).pending?.request.requestId).toBe("r2");

      // Fail R1 now; R2 must stay intact and actionable with zero bogus receipt or notice.
      failR1();
      expect(await pendingR1).toBe(false);
      await flushMicrotasks();

      const afterR1Fail = controller.getSessionState(WSL);
      expect(afterR1Fail.pending?.request.requestId).toBe("r2");
      expect(afterR1Fail.pending?.submitting).toBe(false);
      expect(afterR1Fail.notice.kind).toBe("none");
      expect(afterR1Fail.turns[0]?.receipts.filter((r) => r.requestId === "r2")).toHaveLength(0);
      expect(controller.getChatView(WSL).pending?.request.requestId).toBe("r2");

      // Reply to R2 succeeds exactly once.
      const replyR2 = {
        scope: WSL,
        command: {
          kind: "permission" as const,
          turn,
          requestId: asReq("r2"),
          decision: "deny" as const,
        },
      };
      const firstR2 = controller.replyToPending(WSL, replyR2);
      const secondR2 = controller.replyToPending(WSL, replyR2);
      expect(await firstR2).toBe(true);
      expect(await secondR2).toBe(false);
      expect(
        client
          .getRecordedCommands()
          .filter((c) => c.command.kind === "permission" && c.command.requestId === "r2"),
      ).toHaveLength(1);
      controller.dispose();
    }
  });

  it("2b: delayed submit failure or completion from retired attempt a1 never reclaims active attempt a2 or overwrites its draft", async () => {
    for (const scenario of ["blank_a2", "edited_a2", "late_ok_a1"] as const) {
      const { client, controller } = setup();
      await controller.connectSession(WSL, { capabilities: FULL_CAPS });
      client.enqueueEvent(
        makeEvent(WSL, 1, { kind: "ready", capabilities: FULL_CAPS, model: null }),
      );
      await flushMicrotasks();

      let settleA1!: () => void;
      client.setSubmitHandler((frame) => {
        if (frame.scope.attemptId === "a1" && frame.command.kind === "submit") {
          return new Promise((resolve) => {
            settleA1 = () =>
              resolve(
                scenario === "late_ok_a1"
                  ? { ok: true, value: undefined }
                  : { ok: false, error: "unavailable" },
              );
          });
        }
        return { ok: true, value: undefined };
      });

      controller.setDraft(WSL, "old a1 prompt");
      const oldSubmitPromise = controller.submitDraft(WSL);
      await flushMicrotasks();

      // Reconnect to a2 and bring it ready.
      await controller.connectSession(WSL_A2, { capabilities: FULL_CAPS });
      client.enqueueEvent(
        makeEvent(WSL_A2, 1, { kind: "ready", capabilities: FULL_CAPS, model: null }),
      );
      await flushMicrotasks();

      if (scenario === "edited_a2") {
        controller.setDraft(WSL_A2, "a2 fresh draft");
      }
      client.clearRecordedCommands();

      // Settle old a1 submit now.
      settleA1();
      await oldSubmitPromise;
      await flushMicrotasks();

      const convKey = toConversationKey(WSL_A2);
      expect(controller.getStore().activeScopesByConversation[convKey]?.attemptId).toBe("a2");
      expect(controller.getDraftState(WSL_A2).draft).toBe(
        scenario === "edited_a2" ? "a2 fresh draft" : "",
      );
      expect(controller.getSessionState(WSL_A2).notice.kind).toBe("none");
      expect(controller.getSessionState(WSL_A2).connectionStatus).toBe("ready");
      expect(client.getRecordedCommands().filter((c) => c.scope.attemptId === "a1")).toHaveLength(
        0,
      );
      controller.dispose();
    }
  });

  it("3: gates validateLiveSubmit, validateLiveModelChange, and all retained controller callbacks when stale, disconnected, or superseded", async () => {
    // Pure validation checks across non-ready statuses.
    let store = createLiveChatStore();
    for (const status of ["connecting", "reconnecting", "disconnected", "stale"] as const) {
      store = reduceLiveChatStore(store, {
        type: "ensure_session",
        scope: WSL,
        connectionStatus: status,
        capabilities: FULL_CAPS,
        model: makeModel("local-fast", "low"),
      });
      const st = selectLiveSessionState(store, WSL);
      expect(validateLiveSubmit(st, "send", "hello", []).ok, status).toBe(false);
      expect(validateLiveSubmit(st, "queue", "hello", []).ok, status).toBe(false);
      expect(validateLiveModelChange(st, makeModel("local-deep", "high")).ok, status).toBe(false);
    }
    store = reduceLiveChatStore(store, {
      type: "ensure_session",
      scope: WSL,
      connectionStatus: "ready",
      capabilities: FULL_CAPS,
      model: makeModel("local-fast", "low"),
    });
    const readySt = selectLiveSessionState(store, WSL);
    expect(validateLiveSubmit(readySt, "send", "hello", []).ok).toBe(true);
    expect(validateLiveModelChange(readySt, makeModel("local-deep", "high")).ok).toBe(true);

    // Controller retained callbacks on stale, disconnected, and superseded scopes.
    for (const mode of ["stale", "disconnected", "superseded"] as const) {
      const { client, controller } = setup();
      await controller.connectSession(WSL, {
        capabilities: FULL_CAPS,
        model: makeModel("local-fast", "low"),
      });
      client.enqueueEvent(
        makeEvent(WSL, 1, {
          kind: "ready",
          capabilities: FULL_CAPS,
          model: makeModel("local-fast", "low"),
        }),
      );
      await flushMicrotasks();

      // Seed active turn, pending permission, and a queued follow-up.
      controller.setDraft(WSL, "seed turn");
      expect(await controller.submitDraft(WSL)).toBe(true);
      const seedSubmit = client.getRecordedCommands().find((c) => c.command.kind === "submit");
      if (!seedSubmit || seedSubmit.command.kind !== "submit") throw new Error("Expected submit");
      const seedTurn = seedSubmit.command.turn;

      controller.setDraft(WSL, "queued item");
      expect(await controller.queueFollowUp(WSL)).toBe(true);
      const queuedId = controller.getSessionState(WSL).queuedFollowUps[0]?.id;
      if (!queuedId) throw new Error("Expected queued item");

      client.enqueueEvent(
        makeEvent(WSL, 2, {
          kind: "turn",
          turn: seedTurn,
          update: {
            kind: "permissionRequested",
            requestId: asReq("r-guard"),
            toolCallId: "tool-g",
            action: "edit",
            target: "g.ts",
          },
        }),
      );
      await flushMicrotasks();
      controller.setDraft(WSL, "unsent draft text");

      const retainedReply = {
        scope: WSL,
        command: {
          kind: "permission" as const,
          turn: seedTurn,
          requestId: asReq("r-guard"),
          decision: "allowOnce" as const,
        },
      };

      if (mode === "stale") {
        client.enqueueEvent(
          makeEvent(WSL, 5, {
            kind: "turn",
            turn: seedTurn,
            update: { kind: "text", delta: "GAP" },
          }),
        );
        await flushMicrotasks();
      } else if (mode === "disconnected") {
        controller.disconnectSession(WSL, "Dropped link");
      } else {
        await controller.connectSession(WSL_A2, {
          capabilities: FULL_CAPS,
          model: makeModel("local-fast", "low"),
        });
        client.enqueueEvent(
          makeEvent(WSL_A2, 1, {
            kind: "ready",
            capabilities: FULL_CAPS,
            model: makeModel("local-fast", "low"),
          }),
        );
        await flushMicrotasks();
      }

      const noticeBefore = controller.getSessionState(WSL).notice;
      const queueBefore = controller.getSessionState(WSL).queuedFollowUps;
      const modelBefore = controller.getSessionState(WSL).model;
      const draftBefore = controller.getDraftState(WSL_A2).draft;
      client.clearRecordedCommands();

      expect(await controller.submitDraft(WSL, [asAtt("note")])).toBe(false);
      expect(await controller.queueFollowUp(WSL)).toBe(false);
      expect(await controller.steerTurn(WSL)).toBe(false);
      expect(await controller.stopTurn(WSL)).toBe(false);
      expect(await controller.selectModel(WSL, makeModel("local-deep", "high"))).toBe(false);
      expect(await controller.replyToPending(WSL, retainedReply)).toBe(false);
      expect(await controller.retryKnownFailure(WSL)).toBe(false);
      await controller.resumeQueue(WSL);
      controller.removeQueuedFollowUp(WSL, queuedId);
      controller.restoreQueuedFollowUp(WSL, queuedId);
      await controller.flushDraft(WSL);
      if (mode === "superseded") {
        controller.setDraft(WSL, "should not overwrite a2");
      }

      expect(client.getRecordedCommands()).toHaveLength(0);
      expect(controller.getSessionState(WSL).notice).toEqual(noticeBefore);
      expect(controller.getSessionState(WSL).queuedFollowUps).toEqual(queueBefore);
      expect(controller.getSessionState(WSL).model).toEqual(modelBefore);
      expect(controller.getDraftState(WSL_A2).draft).toBe(draftBefore);

      // Valid ready operations on the active session still succeed.
      if (mode === "superseded") {
        controller.setDraft(WSL_A2, "valid on a2");
        expect(await controller.selectModel(WSL_A2, makeModel("local-deep", "high"))).toBe(true);
        expect(await controller.submitDraft(WSL_A2)).toBe(true);
        expect(controller.getSessionState(WSL_A2).model).toEqual(makeModel("local-deep", "high"));
      } else if (mode === "stale") {
        client.setSnapshot(WSL, {
          scope: WSL,
          resumeAfter: 5,
          capabilities: FULL_CAPS,
          model: makeModel("local-fast", "low"),
          records: [
            { kind: "intent", frame: seedSubmit },
            {
              kind: "event",
              frame: makeEvent(WSL, 5, {
                kind: "turn",
                turn: seedTurn,
                update: { kind: "completed", reason: "endTurn" },
              }),
            },
          ],
        });
        await controller.resyncSession(WSL);
        await flushMicrotasks();
        expect(await controller.selectModel(WSL, makeModel("local-deep", "high"))).toBe(true);
        expect(await controller.submitDraft(WSL)).toBe(true);
      }
      controller.dispose();
    }
  });

  it("4a: drains an explicit a2 flush queued behind delayed a1 saveDraft on success and failure without marking a2 saved", async () => {
    for (const outcome of ["ok", "fail"] as const) {
      const { client, controller } = setup();
      await controller.connectSession(WSL, { capabilities: FULL_CAPS });
      client.enqueueEvent(
        makeEvent(WSL, 1, { kind: "ready", capabilities: FULL_CAPS, model: null }),
      );
      await flushMicrotasks();

      let settleA1!: () => void;
      client.setSubmitHandler((frame) => {
        if (frame.scope.attemptId === "a1" && frame.command.kind === "saveDraft") {
          return new Promise((resolve) => {
            settleA1 = () =>
              resolve(
                outcome === "ok"
                  ? { ok: true, value: undefined }
                  : { ok: false, error: "unavailable" },
              );
          });
        }
        return { ok: true, value: undefined };
      });

      controller.setDraft(WSL, "old text");
      const pA1 = controller.flushDraft(WSL);
      await flushMicrotasks();

      await controller.connectSession(WSL_A2, { capabilities: FULL_CAPS });
      client.enqueueEvent(
        makeEvent(WSL_A2, 1, { kind: "ready", capabilities: FULL_CAPS, model: null }),
      );
      await flushMicrotasks();

      controller.setDraft(WSL_A2, "newer text");
      const pA2 = controller.flushDraft(WSL_A2);
      await flushMicrotasks();
      expect(
        client.getRecordedCommands().filter((c) => c.command.kind === "saveDraft"),
      ).toHaveLength(1);
      settleA1();
      await Promise.all([pA1, pA2]);
      await flushMicrotasks();

      const a2Saves = client
        .getRecordedCommands()
        .filter((c) => c.scope.attemptId === "a2" && c.command.kind === "saveDraft");
      expect(a2Saves.map((c) => (c.command.kind === "saveDraft" ? c.command.text : ""))).toEqual([
        "newer text",
      ]);
      expect(controller.getDraftState(WSL_A2).lastSavedDraft).toBe("newer text");

      // Unchanged text on a2 must not emit duplicate saves.
      await controller.flushDraft(WSL_A2);
      expect(
        client
          .getRecordedCommands()
          .filter((c) => c.scope.attemptId === "a2" && c.command.kind === "saveDraft"),
      ).toHaveLength(1);

      // Cold restore from recorded saveDraft intent frames restores "newer text".
      const coldClient = createScriptedHostClient();
      coldClient.setSnapshot(WSL_A2, {
        scope: WSL_A2,
        resumeAfter: 1,
        capabilities: FULL_CAPS,
        records: client
          .getRecordedCommands()
          .filter((c) => c.command.kind === "saveDraft")
          .map((frame) => ({ kind: "intent" as const, frame })),
      });
      const coldCtrl = createLiveSessionController({
        hostClient: coldClient,
        snapshotSource: coldClient.snapshotSource,
        draftSaveDebounceMs: 0,
      });
      activeControllers.push(coldCtrl);
      await coldCtrl.connectSession(WSL_A2, { capabilities: FULL_CAPS });
      await flushMicrotasks();
      expect(coldCtrl.getDraftState(WSL_A2).draft).toBe("newer text");
      coldCtrl.dispose();
      controller.dispose();
    }

    // Delayed a1 success without an explicit a2 flush must neither mark a2 saved nor replay onto a2.
    const { client, controller } = setup();
    await controller.connectSession(WSL, { capabilities: FULL_CAPS });
    client.enqueueEvent(makeEvent(WSL, 1, { kind: "ready", capabilities: FULL_CAPS, model: null }));
    await flushMicrotasks();

    let resolveA1!: () => void;
    client.setSubmitHandler((frame) =>
      frame.scope.attemptId === "a1" && frame.command.kind === "saveDraft"
        ? new Promise((resolve) => {
            resolveA1 = () => resolve({ ok: true, value: undefined });
          })
        : { ok: true, value: undefined },
    );

    controller.setDraft(WSL, "old text");
    const pA1 = controller.flushDraft(WSL);
    await flushMicrotasks();
    await controller.connectSession(WSL_A2, { capabilities: FULL_CAPS });
    client.enqueueEvent(
      makeEvent(WSL_A2, 1, { kind: "ready", capabilities: FULL_CAPS, model: null }),
    );
    await flushMicrotasks();

    resolveA1();
    await pA1;
    await flushMicrotasks();
    expect(controller.getDraftState(WSL_A2).lastSavedDraft).not.toBe("old text");
    expect(
      client
        .getRecordedCommands()
        .filter((c) => c.scope.attemptId === "a2" && c.command.kind === "saveDraft"),
    ).toHaveLength(0);
  });

  it("4b: old scope flush, cancel, schedule, and syncAfterSubmit never clear a2 debounce timers", async () => {
    vi.useFakeTimers();
    try {
      const client = createScriptedHostClient();
      const controller = createLiveSessionController({
        hostClient: client,
        snapshotSource: client.snapshotSource,
        draftSaveDebounceMs: 50,
      });
      activeControllers.push(controller);
      await controller.connectSession(WSL, { capabilities: FULL_CAPS });
      client.enqueueEvent(
        makeEvent(WSL, 1, { kind: "ready", capabilities: FULL_CAPS, model: null }),
      );
      await flushMicrotasks();

      await controller.connectSession(WSL_A2, { capabilities: FULL_CAPS });
      client.enqueueEvent(
        makeEvent(WSL_A2, 1, { kind: "ready", capabilities: FULL_CAPS, model: null }),
      );
      await flushMicrotasks();
      client.clearRecordedCommands();

      controller.setDraft(WSL_A2, "a2 debounced");
      await controller.flushDraft(WSL);
      controller.setDraft(WSL, "stale a1 edit");
      controller.disconnectSession(WSL, "retired");

      await vi.advanceTimersByTimeAsync(50);
      await flushMicrotasks();

      const saves = client.getRecordedCommands().filter((c) => c.command.kind === "saveDraft");
      expect(saves).toHaveLength(1);
      expect(saves[0]?.scope.attemptId).toBe("a2");
      expect(saves[0]?.command.kind === "saveDraft" ? saves[0].command.text : "").toBe(
        "a2 debounced",
      );
      expect(controller.getDraftState(WSL_A2).lastSavedDraft).toBe("a2 debounced");
      controller.dispose();

      // Direct DraftSaver check covering cancel, flush, schedule, and syncAfterSubmit from retired a1.
      const directClient = createScriptedHostClient();
      let store = reduceLiveChatStore(createLiveChatStore(), {
        type: "ensure_session",
        scope: WSL,
        connectionStatus: "ready",
        capabilities: FULL_CAPS,
      });
      store = reduceLiveChatStore(store, {
        type: "ensure_session",
        scope: WSL_A2,
        connectionStatus: "ready",
        capabilities: FULL_CAPS,
      });
      store = reduceLiveChatStore(store, {
        type: "set_draft",
        scope: WSL_A2,
        draft: "direct a2",
      });
      const saver = createDraftSaver({
        hostClient: directClient,
        getStore: () => store,
        isDisposed: () => false,
        dispatch: (action) => {
          store = reduceLiveChatStore(store, action);
        },
        draftSaveDebounceMs: 50,
      });
      saver.schedule(WSL_A2);
      saver.cancel(WSL);
      await saver.flush(WSL);
      saver.schedule(WSL);
      await saver.syncAfterSubmit(WSL);
      await vi.advanceTimersByTimeAsync(50);
      await flushMicrotasks();

      const directSaves = directClient
        .getRecordedCommands()
        .filter((c) => c.command.kind === "saveDraft");
      expect(directSaves).toHaveLength(1);
      expect(directSaves[0]?.scope.attemptId).toBe("a2");
      expect(directSaves[0]?.command.kind === "saveDraft" ? directSaves[0].command.text : "").toBe(
        "direct a2",
      );
      saver.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});
