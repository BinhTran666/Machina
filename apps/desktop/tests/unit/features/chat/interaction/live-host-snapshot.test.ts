import { afterEach, describe, expect, it } from "vitest";
import type {
  Capabilities,
  EventFrame,
  HostSessionSnapshot,
  RequestId,
  SessionScope,
  SubmissionId,
  TurnId,
  TurnRef,
} from "../../../../../src/bindings/bindings";
import {
  createLiveChatStore,
  reduceLiveChatStore,
  selectLiveSessionState,
} from "../../../../../src/features/chat/interaction/live-session-reducer";
import { createLiveSessionController } from "../../../../../src/features/chat/interaction/live-session-transport";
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
const WIN_A2 = decodeSessionScope({ ...WIN, attemptId: "a2" });
const WIN_A3 = decodeSessionScope({ ...WIN, attemptId: "a3" });
const SIBLING = decodeSessionScope({ ...WIN_A2, sessionId: "sibling" });
const WSL_A2 = decodeSessionScope({ ...WIN_A2, host: { kind: "wsl", distro: "Ubuntu" } });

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

const makeSnapshot = (
  scope: SessionScope,
  sequence: number,
  activeTurn: HostSessionSnapshot["activeTurn"],
): HostSessionSnapshot => ({
  protocolVersion: 1,
  scope,
  sequence,
  capabilities: FULL_CAPS,
  model: null,
  activeTurn,
});

const submitIntent = (scope: SessionScope, turn: TurnRef, text: string) => ({
  kind: "intent" as const,
  frame: decodeCommandFrame({
    protocolVersion: 1,
    scope,
    command: { kind: "submit", turn, mode: "send", text, attachments: [] },
  }),
});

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

describe("read-only host session snapshot on quiet live reattach", () => {
  it("restores running activeTurn with zero provider frames, enables stop/steer, blocks send, and never restores approvals", async () => {
    const client = createScriptedHostClient();
    const t1 = makeTurn("t1", "s1");
    client.setSnapshot(WIN_A2, {
      scope: WIN,
      resumeAfter: 3,
      capabilities: FULL_CAPS,
      records: [
        submitIntent(WIN, t1, "hold-quiet"),
        {
          kind: "event",
          frame: makeEvent(WIN, 2, {
            kind: "turn",
            turn: t1,
            update: { kind: "delivery", state: "acknowledged" },
          }),
        },
        {
          kind: "event",
          frame: makeEvent(WIN, 3, {
            kind: "turn",
            turn: t1,
            update: {
              kind: "permissionRequested",
              requestId: asReq("r-expired"),
              toolCallId: "tool-1",
              action: "edit",
              target: "file.txt",
            },
          }),
        },
      ],
    });
    client.setHostSnapshot(WIN_A2, makeSnapshot(WIN_A2, 0, { turn: t1, state: "running" }));

    const controller = createLiveSessionController({
      hostClient: client,
      snapshotSource: client.snapshotSource,
      draftSaveDebounceMs: 0,
    });
    activeControllers.push(controller);

    await controller.connectSession(WIN_A2, { capabilities: FULL_CAPS });
    await flushMicrotasks();

    const state = controller.getSessionState(WIN_A2);
    expect(state.connectionStatus).toBe("ready");
    expect(state.activeTurn).toEqual(t1);
    expect(state.activeTurnSteerable).toBe(true);
    expect(state.pending).toBeNull();
    expect(state.lastEventSequence).toBe(0);
    expect(state.turns[0]?.receipts[0]?.status).toBe("expired");

    controller.setDraft(WIN_A2, "Blocked send");
    expect(await controller.submitDraft(WIN_A2)).toBe(false);
    controller.setDraft(WIN_A2, "Steer live");
    expect(await controller.steerTurn(WIN_A2)).toBe(true);
    expect(await controller.stopTurn(WIN_A2)).toBe(true);

    const cmds = client.getRecordedCommands().map((c) => c.command);
    expect(cmds[0]).toEqual({ kind: "resume", after: 3 });
    expect(cmds[1]).toMatchObject({ kind: "submit", mode: "steer" });
    const steerTurn = cmds[1]?.kind === "submit" ? cmds[1].turn : null;
    expect(steerTurn?.turnId).toBe(t1.turnId);
    expect(steerTurn?.submissionId).not.toBe(t1.submissionId);
    expect(cmds[2]).toEqual({ kind: "stop", turn: steerTurn });
    expect(cmds.filter((c) => c.kind === "submit" && c.mode === "send")).toHaveLength(0);
  });

  it("restores awaitingAck with stop enabled, steer disabled, and uncertain delivery preserved", async () => {
    const client = createScriptedHostClient();
    const t1 = makeTurn("t1", "s1");
    client.setSnapshot(WIN_A2, {
      scope: WIN,
      resumeAfter: 1,
      capabilities: FULL_CAPS,
      records: [submitIntent(WIN, t1, "maybe-sent")],
    });
    client.setHostSnapshot(WIN_A2, makeSnapshot(WIN_A2, 0, { turn: t1, state: "awaitingAck" }));

    const controller = createLiveSessionController({
      hostClient: client,
      snapshotSource: client.snapshotSource,
      draftSaveDebounceMs: 0,
    });
    activeControllers.push(controller);

    await controller.connectSession(WIN_A2, { capabilities: FULL_CAPS });
    await flushMicrotasks();

    const state = controller.getSessionState(WIN_A2);
    expect(state.activeTurn).toEqual(t1);
    expect(state.activeTurnSteerable).toBe(false);
    expect(state.turns[0]?.delivery).toBe("unconfirmed");
    expect(state.notice.kind).toBe("uncertain_delivery");

    controller.setDraft(WIN_A2, "Cannot steer yet");
    expect(await controller.steerTurn(WIN_A2)).toBe(false);
    expect(await controller.stopTurn(WIN_A2)).toBe(true);
    expect(client.getRecordedCommands().at(-1)?.command).toEqual({ kind: "stop", turn: t1 });
  });

  it("restores cancelling with stopPending true and blocks duplicate stop and steer until settled", async () => {
    const client = createScriptedHostClient();
    const t1 = makeTurn("t1", "s1");
    client.setSnapshot(WIN_A2, {
      scope: WIN,
      resumeAfter: 1,
      capabilities: FULL_CAPS,
      records: [submitIntent(WIN, t1, "stopping")],
    });
    client.setHostSnapshot(WIN_A2, makeSnapshot(WIN_A2, 0, { turn: t1, state: "cancelling" }));

    const controller = createLiveSessionController({
      hostClient: client,
      snapshotSource: client.snapshotSource,
      draftSaveDebounceMs: 0,
    });
    activeControllers.push(controller);

    await controller.connectSession(WIN_A2, { capabilities: FULL_CAPS });
    await flushMicrotasks();

    const state = controller.getSessionState(WIN_A2);
    expect(state.activeTurn).toEqual(t1);
    expect(state.stopPending).toBe(true);
    expect(state.activeTurnSteerable).toBe(false);
    controller.setDraft(WIN_A2, "Steer blocked");
    expect(await controller.steerTurn(WIN_A2)).toBe(false);
    expect(await controller.stopTurn(WIN_A2)).toBe(false);

    client.enqueueEvent(
      makeEvent(WIN_A2, 1, {
        kind: "turn",
        turn: t1,
        update: { kind: "completed", reason: "cancelled" },
      }),
    );
    await flushMicrotasks();
    expect(controller.getSessionState(WIN_A2).activeTurn).toBeNull();
    expect(controller.getSessionState(WIN_A2).stopPending).toBe(false);
  });

  it("keeps activeTurn null when daemon snapshot reports idle after completion", async () => {
    const client = createScriptedHostClient();
    client.setSnapshot(WIN_A2, {
      scope: WIN,
      resumeAfter: 1,
      capabilities: FULL_CAPS,
      records: [],
    });
    client.setHostSnapshot(WIN_A2, makeSnapshot(WIN_A2, 0, null));

    const controller = createLiveSessionController({
      hostClient: client,
      snapshotSource: client.snapshotSource,
      draftSaveDebounceMs: 0,
    });
    activeControllers.push(controller);

    await controller.connectSession(WIN_A2, { capabilities: FULL_CAPS });
    await flushMicrotasks();
    expect(controller.getSessionState(WIN_A2).activeTurn).toBeNull();
    controller.setDraft(WIN_A2, "Fresh message");
    expect(await controller.submitDraft(WIN_A2)).toBe(true);
  });

  it("rejects stale completion-race, sealed-turn, and wrong-scope snapshots", async () => {
    const client = createScriptedHostClient();
    const t1 = makeTurn("t1", "s1");
    client.setSnapshot(WIN_A2, {
      scope: WIN,
      resumeAfter: 1,
      capabilities: FULL_CAPS,
      records: [
        submitIntent(WIN, t1, "done"),
        {
          kind: "event",
          frame: makeEvent(WIN, 1, {
            kind: "turn",
            turn: t1,
            update: { kind: "completed", reason: "endTurn" },
          }),
        },
      ],
    });
    client.setHostSnapshot(WIN_A2, makeSnapshot(WIN_A2, 0, { turn: t1, state: "running" }));

    const controller = createLiveSessionController({
      hostClient: client,
      snapshotSource: client.snapshotSource,
      draftSaveDebounceMs: 0,
    });
    activeControllers.push(controller);

    await controller.connectSession(WIN_A2, { capabilities: FULL_CAPS });
    await flushMicrotasks();
    // Sealed completed turn rejected even at sequence 0.
    expect(controller.getSessionState(WIN_A2).activeTurn).toBeNull();
    expect(controller.getSessionState(WIN_A2).rejectedEventCount).toBe(1);
    controller.dispose();

    // Mismatched session, host, and superseded attempt fail closed without touching state.
    for (const badScope of [SIBLING, WSL_A2, WIN]) {
      const c2 = createLiveSessionController({
        hostClient: client,
        snapshotSource: client.snapshotSource,
        draftSaveDebounceMs: 0,
      });
      activeControllers.push(c2);
      client.setHostSnapshot(WIN_A2, makeSnapshot(badScope, 0, { turn: t1, state: "running" }));
      await c2.connectSession(WIN_A2, { capabilities: FULL_CAPS });
      await flushMicrotasks();
      expect(c2.getSessionState(WIN_A2).connectionStatus).toBe("disconnected");
      expect(c2.getSessionState(WIN_A2).sessionError).toBe("stale");
      expect(c2.getSessionState(WIN_A2).activeTurn).toBeNull();
      c2.dispose();
    }

    // Delayed snapshot resolving after a live completion at sequence 1 is ignored.
    const c3 = createLiveSessionController({
      hostClient: client,
      snapshotSource: client.snapshotSource,
      draftSaveDebounceMs: 0,
    });
    activeControllers.push(c3);
    const t2 = makeTurn("t2", "s2");
    client.setSnapshot(WIN_A2, {
      scope: WIN,
      resumeAfter: 1,
      capabilities: FULL_CAPS,
      records: [submitIntent(WIN, t2, "in-flight")],
    });
    client.setHostSnapshot(WIN_A2, makeSnapshot(WIN_A2, 0, null));
    await c3.connectSession(WIN_A2, { capabilities: FULL_CAPS });
    client.enqueueEvent(
      makeEvent(WIN_A2, 1, {
        kind: "turn",
        turn: t2,
        update: { kind: "completed", reason: "endTurn" },
      }),
    );
    await flushMicrotasks();
    expect(c3.getSessionState(WIN_A2).lastEventSequence).toBe(1);
    expect(c3.getSessionState(WIN_A2).activeTurn).toBeNull();

    // Resync returning stale seq 0 snapshot after live completion at seq 1 must reject it.
    client.setHostSnapshot(WIN_A2, makeSnapshot(WIN_A2, 0, { turn: t2, state: "running" }));
    client.setSnapshot(WIN_A2, {
      scope: WIN_A2,
      resumeAfter: 1,
      capabilities: FULL_CAPS,
      records: [
        submitIntent(WIN_A2, t2, "in-flight"),
        {
          kind: "event",
          frame: makeEvent(WIN_A2, 1, {
            kind: "turn",
            turn: t2,
            update: { kind: "completed", reason: "endTurn" },
          }),
        },
      ],
    });
    await c3.resyncSession(WIN_A2);
    await flushMicrotasks();
    expect(c3.getSessionState(WIN_A2).activeTurn).toBeNull();
    expect(c3.getSessionState(WIN_A2).rejectedEventCount).toBe(1);
  });

  it("ignores delayed snapshot after superseding attempt and fails closed on host errors", async () => {
    const client = createScriptedHostClient();
    const t1 = makeTurn("t1", "s1");
    let resolveDelayed!: (value: { ok: true; value: HostSessionSnapshot }) => void;
    client.setSnapshot(WIN_A2, {
      scope: WIN,
      resumeAfter: 1,
      capabilities: FULL_CAPS,
      records: [],
    });
    client.setSnapshot(WIN_A3, {
      scope: WIN_A2,
      resumeAfter: 1,
      capabilities: FULL_CAPS,
      records: [],
    });
    client.setHostSnapshotHandler((scope) => {
      if (scope.attemptId === "a2") {
        return new Promise((resolve) => {
          resolveDelayed = resolve;
        });
      }
      return { ok: true, value: makeSnapshot(WIN_A3, 0, null) };
    });

    const controller = createLiveSessionController({
      hostClient: client,
      snapshotSource: client.snapshotSource,
      draftSaveDebounceMs: 0,
    });
    activeControllers.push(controller);

    const p2 = controller.connectSession(WIN_A2, { capabilities: FULL_CAPS });
    await flushMicrotasks();
    await controller.connectSession(WIN_A3, { capabilities: FULL_CAPS });
    await flushMicrotasks();
    resolveDelayed({ ok: true, value: makeSnapshot(WIN_A2, 0, { turn: t1, state: "running" }) });
    await p2;
    await flushMicrotasks();
    expect(controller.getSessionState(WIN_A3).connectionStatus).toBe("ready");
    expect(controller.getSessionState(WIN_A3).activeTurn).toBeNull();

    client.setHostSnapshotHandler(() => ({ ok: false, error: "unavailable" }));
    const cFail = createLiveSessionController({
      hostClient: client,
      snapshotSource: client.snapshotSource,
      draftSaveDebounceMs: 0,
    });
    activeControllers.push(cFail);
    await cFail.connectSession(WIN_A2, { capabilities: FULL_CAPS });
    await flushMicrotasks();
    expect(cFail.getSessionState(WIN_A2).connectionStatus).toBe("disconnected");
    expect(cFail.getSessionState(WIN_A2).sessionError).toBe("unavailable");
  });

  it("rejects delayed apply_host_snapshot at seq 0 after live Completed at seq 1 in reducer", () => {
    const t1 = makeTurn("t1", "s1");
    let store = createLiveChatStore();
    store = reduceLiveChatStore(store, {
      type: "ensure_session",
      scope: WIN_A2,
      connectionStatus: "ready",
      capabilities: FULL_CAPS,
    });
    store = reduceLiveChatStore(store, {
      type: "apply_event_frame",
      scope: WIN_A2,
      frame: makeEvent(WIN_A2, 1, {
        kind: "turn",
        turn: t1,
        update: { kind: "completed", reason: "endTurn" },
      }),
    });
    store = reduceLiveChatStore(store, {
      type: "apply_host_snapshot",
      scope: WIN_A2,
      snapshot: makeSnapshot(WIN_A2, 0, { turn: t1, state: "running" }),
    });
    const st = selectLiveSessionState(store, WIN_A2);
    expect(st.activeTurn).toBeNull();
    expect(st.turns[0]?.sealed).toBe(true);
    expect(st.lastEventSequence).toBe(1);
    expect(st.rejectedEventCount).toBe(1);
  });
});
