import { describe, expect, it } from "vitest";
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
import {
  createLiveChatStore,
  projectChatView,
  reduceLiveChatStore,
  selectConversationDraft,
  selectLiveSessionState,
  validateLiveModelChange,
  validateLiveSubmit,
} from "../../../../../src/features/chat/interaction/live-session-reducer";
import { EMPTY_CAPABILITIES } from "../../../../../src/features/chat/interaction/live-session-errors";
import type {
  SessionSnapshot,
  SessionSnapshotRecord,
} from "../../../../../src/features/chat/interaction/live-session-types";
import {
  classifyLiveComposerKeyDown,
  type ComposerKeyInput,
} from "../../../../../src/features/chat/keyboard-submission";
import { decodeSessionScope, selection } from "../../../../../src/features/chat/session-codec";
import { matchesPendingReply } from "../../../../../src/features/chat/session-contract";
import {
  decodeCommandFrame,
  decodeEventFrame,
} from "../../../../../src/features/chat/session-frames";
import { toConversationKey, toSessionKey } from "../../../../../src/features/chat/session-identity";

const BASE_SCOPE = {
  worktreeId: "Oak/a",
  providerId: "sample",
  profileId: 7,
  sessionId: "main",
  attemptId: "a1",
};

const WIN_SCOPE = decodeSessionScope({ ...BASE_SCOPE, host: { kind: "windows" } });
const WSL_UBUNTU = decodeSessionScope({ ...BASE_SCOPE, host: { kind: "wsl", distro: "Ubuntu" } });
const WSL_UBUNTU_LOWER = decodeSessionScope({
  ...BASE_SCOPE,
  host: { kind: "wsl", distro: "ubuntu" },
});
const WSL_DEBIAN = decodeSessionScope({ ...BASE_SCOPE, host: { kind: "wsl", distro: "Debian" } });
const WSL_RECONNECTED = decodeSessionScope({ ...WSL_UBUNTU, attemptId: "a2" });
const FIFTH_SCOPE = decodeSessionScope(fixture.minimal.scope);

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

const makeTurn = (turnId: string, submissionId: string): TurnRef =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test helper creates valid wire IDs from fixture strings
  ({ turnId: turnId as TurnId, submissionId: submissionId as SubmissionId });
const asReq = (value: string): RequestId =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test helper creates valid wire IDs
  value as RequestId;
const asAttachment = (value: string): AttachmentId =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test helper creates valid wire IDs
  value as AttachmentId;

const makeEvent = (scope: SessionScope, sequence: number, event: unknown): EventFrame =>
  decodeEventFrame({ protocolVersion: 1, scope, sequence, event });

const makeReady = (
  scope: SessionScope,
  sequence: number,
  capabilities: Capabilities,
  model: ModelSelection | null = null,
): EventFrame => makeEvent(scope, sequence, { kind: "ready", capabilities, model });

const makeModel = (modelId: string, effort: string | null): ModelSelection =>
  selection({ modelId, effort });

function applyEvents(
  initial: ReturnType<typeof createLiveChatStore>,
  scope: SessionScope,
  frames: readonly EventFrame[],
) {
  let store = initial;
  for (const frame of frames) {
    store = reduceLiveChatStore(store, { type: "apply_event_frame", scope, frame });
  }
  return store;
}

describe("live session reducer AC1-AC5", () => {
  it("AC1: isolates drafts, cursor selections, pending permissions, and late events across Windows and WSL sharing IDs", () => {
    expect(toSessionKey(WIN_SCOPE)).not.toBe(toSessionKey(WSL_UBUNTU));
    expect(toSessionKey(WSL_UBUNTU)).not.toBe(toSessionKey(WSL_UBUNTU_LOWER));
    expect(toSessionKey(WSL_UBUNTU)).not.toBe(toSessionKey(WSL_DEBIAN));
    expect(toConversationKey(WSL_UBUNTU)).toBe(toConversationKey(WSL_RECONNECTED));
    expect(toSessionKey(WSL_UBUNTU)).not.toBe(toSessionKey(WSL_RECONNECTED));

    let store = createLiveChatStore();
    for (const scope of [WIN_SCOPE, WSL_UBUNTU, WSL_UBUNTU_LOWER, WSL_DEBIAN]) {
      store = reduceLiveChatStore(store, {
        type: "apply_event_frame",
        scope,
        frame: makeReady(scope, 1, FULL_CAPS),
      });
    }

    store = reduceLiveChatStore(store, {
      type: "set_draft",
      scope: WIN_SCOPE,
      draft: "Windows draft text",
    });
    store = reduceLiveChatStore(store, {
      type: "set_draft_selection",
      scope: WIN_SCOPE,
      selection: { start: 3, end: 7, direction: "forward" },
    });
    store = reduceLiveChatStore(store, {
      type: "set_draft",
      scope: WSL_UBUNTU,
      draft: "WSL Ubuntu draft text",
    });
    store = reduceLiveChatStore(store, {
      type: "set_draft_selection",
      scope: WSL_UBUNTU,
      selection: { start: 11, end: 11, direction: "none" },
    });

    const t1 = makeTurn("t1", "s1");
    store = reduceLiveChatStore(store, {
      type: "begin_submit",
      scope: WIN_SCOPE,
      turn: t1,
      mode: "send",
      text: "Inspect win",
      attachments: [],
      clearDraft: false,
    });
    store = reduceLiveChatStore(store, {
      type: "apply_event_frame",
      scope: WIN_SCOPE,
      frame: makeEvent(WIN_SCOPE, 2, {
        kind: "turn",
        turn: t1,
        update: {
          kind: "permissionRequested",
          requestId: asReq("r-win"),
          toolCallId: "tool-1",
          action: "edit",
          target: "win.txt",
        },
      }),
    });

    // Foreign-scope frames targeting WIN_SCOPE must be rejected without advancing sequence.
    store = reduceLiveChatStore(store, {
      type: "apply_event_frame",
      scope: WIN_SCOPE,
      frame: makeEvent(WSL_UBUNTU, 3, {
        kind: "turn",
        turn: t1,
        update: { kind: "completed", reason: "endTurn" },
      }),
    });
    store = reduceLiveChatStore(store, {
      type: "apply_event_frame",
      scope: WSL_UBUNTU,
      frame: makeEvent(WSL_UBUNTU_LOWER, 2, {
        kind: "turn",
        turn: t1,
        update: { kind: "text", delta: "wrong distro case" },
      }),
    });

    expect(selectConversationDraft(store, WIN_SCOPE)).toEqual({
      draft: "Windows draft text",
      selection: { start: 3, end: 7, direction: "forward" },
      lastSavedDraft: null,
    });
    expect(selectConversationDraft(store, WSL_UBUNTU)).toEqual({
      draft: "WSL Ubuntu draft text",
      selection: { start: 11, end: 11, direction: "none" },
      lastSavedDraft: null,
    });
    expect(selectLiveSessionState(store, WIN_SCOPE).pending?.request.requestId).toBe("r-win");
    expect(selectLiveSessionState(store, WIN_SCOPE).lastEventSequence).toBe(2);
    expect(selectLiveSessionState(store, WIN_SCOPE).rejectedEventCount).toBe(1);
    expect(selectLiveSessionState(store, WSL_UBUNTU).pending).toBeNull();
    expect(selectLiveSessionState(store, WSL_UBUNTU).lastEventSequence).toBe(1);
    expect(selectLiveSessionState(store, WSL_UBUNTU).rejectedEventCount).toBe(1);

    // Finish t1 on WSL, start t2, then replay late chunk & completion for t1 and old attempt.
    const t2 = makeTurn("t2", "s2");
    store = reduceLiveChatStore(store, {
      type: "begin_submit",
      scope: WSL_UBUNTU,
      turn: t1,
      mode: "send",
      text: "First WSL turn",
      attachments: [],
      clearDraft: false,
    });
    store = applyEvents(store, WSL_UBUNTU, [
      makeEvent(WSL_UBUNTU, 2, { kind: "turn", turn: t1, update: { kind: "text", delta: "One" } }),
      makeEvent(WSL_UBUNTU, 3, {
        kind: "turn",
        turn: t1,
        update: { kind: "completed", reason: "endTurn" },
      }),
    ]);
    store = reduceLiveChatStore(store, {
      type: "begin_submit",
      scope: WSL_UBUNTU,
      turn: t2,
      mode: "send",
      text: "Second WSL turn",
      attachments: [],
      clearDraft: false,
    });
    store = applyEvents(store, WSL_UBUNTU, [
      makeEvent(WSL_UBUNTU, 4, { kind: "turn", turn: t1, update: { kind: "text", delta: "LATE" } }),
      makeEvent(WSL_UBUNTU, 5, {
        kind: "turn",
        turn: t1,
        update: { kind: "completed", reason: "endTurn" },
      }),
    ]);

    const wslState = selectLiveSessionState(store, WSL_UBUNTU);
    expect(wslState.turns[0]?.text).toBe("One");
    expect(wslState.turns[1]?.status).toBe("submitting");
    expect(wslState.turns[1]?.sealed).toBe(false);
    expect(wslState.activeTurn).toEqual(t2);
    expect(wslState.rejectedEventCount).toBe(3);

    // Draft survives reconnect to attempt a2, while old attempt a1 frame is rejected.
    store = reduceLiveChatStore(store, {
      type: "ensure_session",
      scope: WSL_RECONNECTED,
      connectionStatus: "ready",
      capabilities: FULL_CAPS,
    });
    expect(selectConversationDraft(store, WSL_RECONNECTED).draft).toBe("WSL Ubuntu draft text");
    expect(selectConversationDraft(store, WSL_RECONNECTED).selection).toEqual({
      start: 11,
      end: 11,
      direction: "none",
    });
    store = reduceLiveChatStore(store, {
      type: "apply_event_frame",
      scope: WSL_RECONNECTED,
      frame: makeEvent(WSL_UBUNTU, 1, {
        kind: "turn",
        turn: t2,
        update: { kind: "completed", reason: "endTurn" },
      }),
    });
    expect(selectLiveSessionState(store, WSL_RECONNECTED).rejectedEventCount).toBe(1);
    expect(selectLiveSessionState(store, WSL_RECONNECTED).lastEventSequence).toBe(0);
  });

  it("AC2: folds the rich compatibility trace and snapshots without double-appending text or rerunning tools", () => {
    const scope = decodeSessionScope(fixture.rich.scope);
    const records: SessionSnapshotRecord[] = [];
    for (const step of fixture.rich.steps) {
      records.push({
        kind: "intent",
        frame: decodeCommandFrame({ protocolVersion: 1, scope, command: step.command }),
      });
      for (const entry of step.events) {
        records.push({
          kind: "event",
          frame: decodeEventFrame({ protocolVersion: 1, scope, ...entry }),
        });
      }
    }
    const snapshot: SessionSnapshot = {
      scope,
      resumeAfter: 15,
      records: [...records, records[records.length - 2]!], // duplicate seq 14 must be ignored
    };

    let store = createLiveChatStore();
    store = reduceLiveChatStore(store, { type: "apply_snapshot", scope, snapshot });
    let state = selectLiveSessionState(store, scope);
    expect(state.lastEventSequence).toBe(15);
    expect(state.turns).toHaveLength(2);
    expect(state.turns[0]?.prompt).toBe("Inspect the note");
    expect(state.turns[0]?.attachments).toEqual(["note"]);
    expect(state.turns[0]?.tools).toHaveLength(1);
    expect(state.turns[0]?.tools[0]?.status).toBe("denied");
    expect(state.turns[0]?.receipts[0]?.status).toBe("denied");
    expect(state.turns[0]?.text).toBe("Unchanged.");
    expect(state.turns[1]?.prompt).toBe("Explain");
    expect(state.turns[1]?.receipts[0]?.status).toBe("answered");
    expect(state.turns[1]?.receipts[0]?.answer).toBe("Short");
    expect(state.turns[1]?.text).toBe("Edit denied.");
    expect(state.pending).toBeNull();

    // Duplicate sequence 15 is ignored idempotently.
    store = reduceLiveChatStore(store, {
      type: "apply_event_frame",
      scope,
      frame: makeEvent(scope, 15, {
        kind: "turn",
        turn: makeTurn("t2", "s2"),
        update: { kind: "text", delta: "DUPLICATE" },
      }),
    });
    expect(selectLiveSessionState(store, scope).turns[1]?.text).toBe("Edit denied.");

    // Sequence gap marks stale and clears actionability.
    store = reduceLiveChatStore(store, {
      type: "apply_event_frame",
      scope,
      frame: makeEvent(scope, 17, {
        kind: "turn",
        turn: makeTurn("t2", "s2"),
        update: { kind: "text", delta: "SKIPPED" },
      }),
    });
    state = selectLiveSessionState(store, scope);
    expect(state.connectionStatus).toBe("stale");
    expect(state.resyncRequired).toBe(true);
    expect(state.sessionError).toBe("stale");
    expect(state.notice.kind).toBe("stale");
    expect(state.turns[1]?.text).toBe("Edit denied.");

    // Re-applying snapshot replaces state cleanly with no double-appending.
    store = reduceLiveChatStore(store, { type: "apply_snapshot", scope, snapshot });
    state = selectLiveSessionState(store, scope);
    expect(state.connectionStatus).toBe("ready");
    expect(state.resyncRequired).toBe(false);
    expect(state.turns[1]?.text).toBe("Edit denied.");
    expect(state.turns[0]?.tools).toHaveLength(1);
  });

  it("AC2: surfaces explicit failed, cancelled, notSent, and uncertain delivery states without duplicating tools", () => {
    let store = createLiveChatStore();
    store = reduceLiveChatStore(store, {
      type: "apply_event_frame",
      scope: WSL_UBUNTU,
      frame: makeReady(WSL_UBUNTU, 1, FULL_CAPS),
    });
    const t1 = makeTurn("t1", "s1");
    store = reduceLiveChatStore(store, {
      type: "begin_submit",
      scope: WSL_UBUNTU,
      turn: t1,
      mode: "send",
      text: "Check tool",
      attachments: [],
      clearDraft: true,
    });
    store = applyEvents(store, WSL_UBUNTU, [
      makeEvent(WSL_UBUNTU, 2, {
        kind: "turn",
        turn: t1,
        update: {
          kind: "tool",
          toolCallId: "tool-1",
          title: "Run",
          status: "completed",
          output: "ok",
        },
      }),
      makeEvent(WSL_UBUNTU, 3, {
        kind: "turn",
        turn: t1,
        update: {
          kind: "tool",
          toolCallId: "tool-1",
          title: "Run",
          status: "running",
          output: "stale",
        },
      }),
      makeEvent(WSL_UBUNTU, 4, {
        kind: "turn",
        turn: t1,
        update: { kind: "completed", reason: "cancelled" },
      }),
    ]);
    let state = selectLiveSessionState(store, WSL_UBUNTU);
    expect(state.turns[0]?.tools).toHaveLength(1);
    expect(state.turns[0]?.tools[0]?.status).toBe("completed");
    expect(state.turns[0]?.status).toBe("cancelled");
    expect(state.notice.kind).toBe("cancelled");

    const t2 = makeTurn("t2", "s2");
    store = reduceLiveChatStore(store, {
      type: "begin_submit",
      scope: WSL_UBUNTU,
      turn: t2,
      mode: "send",
      text: "Not sent prompt",
      attachments: [asAttachment("doc-1")],
      clearDraft: true,
    });
    store = reduceLiveChatStore(store, {
      type: "apply_event_frame",
      scope: WSL_UBUNTU,
      frame: makeEvent(WSL_UBUNTU, 5, {
        kind: "turn",
        turn: t2,
        update: { kind: "delivery", state: "notSent" },
      }),
    });
    state = selectLiveSessionState(store, WSL_UBUNTU);
    expect(state.turns[1]?.status).toBe("failed");
    expect(state.notice.kind).toBe("known_failure");
    expect(selectConversationDraft(store, WSL_UBUNTU).draft).toBe("Not sent prompt");

    const t3 = makeTurn("t3", "s3");
    store = reduceLiveChatStore(store, {
      type: "begin_submit",
      scope: WSL_UBUNTU,
      turn: t3,
      mode: "send",
      text: "Ambiguous prompt",
      attachments: [],
      clearDraft: true,
    });
    store = reduceLiveChatStore(store, {
      type: "apply_event_frame",
      scope: WSL_UBUNTU,
      frame: makeEvent(WSL_UBUNTU, 6, {
        kind: "turn",
        turn: t3,
        update: { kind: "delivery", state: "unconfirmed" },
      }),
    });
    state = selectLiveSessionState(store, WSL_UBUNTU);
    expect(state.turns[2]?.status).toBe("uncertain_delivery");
    expect(state.notice.kind).toBe("uncertain_delivery");
    expect(selectConversationDraft(store, WSL_UBUNTU).draft).toBe("");

    const t4 = makeTurn("t4", "s4");
    store = reduceLiveChatStore(store, {
      type: "begin_submit",
      scope: WSL_UBUNTU,
      turn: t4,
      mode: "send",
      text: "Timeout prompt",
      attachments: [],
      clearDraft: true,
    });
    store = reduceLiveChatStore(store, {
      type: "submit_failed",
      scope: WSL_UBUNTU,
      turn: t4,
      mode: "send",
      text: "Timeout prompt",
      attachments: [],
      error: "timeout",
    });
    expect(selectLiveSessionState(store, WSL_UBUNTU).notice.kind).toBe("uncertain_delivery");
    expect(selectLiveSessionState(store, WSL_UBUNTU).turns[3]?.status).toBe("uncertain_delivery");
  });

  it("AC3: gates composer actions by capabilities and pauses queue on failure", () => {
    const modelOnly: Capabilities = { ...EMPTY_CAPABILITIES, modelSelection: true };
    let store = createLiveChatStore();
    store = reduceLiveChatStore(store, {
      type: "apply_event_frame",
      scope: WSL_UBUNTU,
      frame: makeReady(WSL_UBUNTU, 1, modelOnly),
    });
    const limited = selectLiveSessionState(store, WSL_UBUNTU);
    expect(validateLiveSubmit(limited, "queue", "Next", []).ok).toBe(false);
    expect(validateLiveSubmit(limited, "steer", "Steer", []).ok).toBe(false);
    expect(validateLiveSubmit(limited, "send", "With file", [asAttachment("a")]).ok).toBe(false);
    expect(validateLiveSubmit(limited, "send", "   ", []).ok).toBe(false);
    expect(validateLiveModelChange(limited, makeModel("local", "high")).ok).toBe(false);
    expect(validateLiveModelChange(limited, makeModel("local", null)).ok).toBe(true);

    // Enable full capabilities and test steer + queue pause on failure.
    store = reduceLiveChatStore(store, {
      type: "apply_event_frame",
      scope: WSL_UBUNTU,
      frame: makeReady(WSL_UBUNTU, 2, FULL_CAPS, makeModel("local", "low")),
    });
    const t1 = makeTurn("t1", "s1");
    store = reduceLiveChatStore(store, {
      type: "begin_submit",
      scope: WSL_UBUNTU,
      turn: t1,
      mode: "send",
      text: "Primary",
      attachments: [],
      clearDraft: true,
    });
    expect(
      validateLiveSubmit(selectLiveSessionState(store, WSL_UBUNTU), "steer", "Focus", []).ok,
    ).toBe(true);
    store = reduceLiveChatStore(store, {
      type: "begin_submit",
      scope: WSL_UBUNTU,
      turn: makeTurn("t1", "s2"),
      mode: "steer",
      text: "Focus",
      attachments: [],
      clearDraft: true,
    });
    expect(selectLiveSessionState(store, WSL_UBUNTU).activeTurn).toEqual(makeTurn("t1", "s2"));

    store = reduceLiveChatStore(store, {
      type: "enqueue_follow_up",
      scope: WSL_UBUNTU,
      id: "q1",
      text: "Follow up one",
      attachments: [],
      clearDraft: true,
    });
    store = reduceLiveChatStore(store, {
      type: "apply_event_frame",
      scope: WSL_UBUNTU,
      frame: makeEvent(WSL_UBUNTU, 3, {
        kind: "turn",
        turn: makeTurn("t1", "s2"),
        update: { kind: "failed", error: "unavailable" },
      }),
    });
    const paused = selectLiveSessionState(store, WSL_UBUNTU);
    expect(paused.queuePaused).toBe(true);
    expect(paused.queuedFollowUps[0]?.status).toBe("paused");
    expect(paused.notice.kind).toBe("session_failed");

    store = reduceLiveChatStore(store, { type: "resume_queue", scope: WSL_UBUNTU });
    expect(selectLiveSessionState(store, WSL_UBUNTU).queuePaused).toBe(false);
    expect(selectLiveSessionState(store, WSL_UBUNTU).queuedFollowUps[0]?.status).toBe("waiting");
  });

  it("AC4: enforces single pending reply lock, clears actionability on expiry/disconnect/supersession, and restores cold snapshots non-actionably", () => {
    const t1 = makeTurn("t1", "s1");
    let store = createLiveChatStore();
    store = reduceLiveChatStore(store, {
      type: "apply_event_frame",
      scope: WSL_UBUNTU,
      frame: makeReady(WSL_UBUNTU, 1, FULL_CAPS),
    });
    store = reduceLiveChatStore(store, {
      type: "begin_submit",
      scope: WSL_UBUNTU,
      turn: t1,
      mode: "send",
      text: "Need approval",
      attachments: [],
      clearDraft: true,
    });
    store = reduceLiveChatStore(store, {
      type: "apply_event_frame",
      scope: WSL_UBUNTU,
      frame: makeEvent(WSL_UBUNTU, 2, {
        kind: "turn",
        turn: t1,
        update: {
          kind: "permissionRequested",
          requestId: asReq("r1"),
          toolCallId: "tool-1",
          action: "edit",
          target: "a.ts",
        },
      }),
    });
    const reply = {
      scope: WSL_UBUNTU,
      command: {
        kind: "permission" as const,
        turn: t1,
        requestId: asReq("r1"),
        decision: "allowOnce" as const,
      },
    };
    expect(
      matchesPendingReply(
        projectChatView(store, WSL_UBUNTU, () => {}),
        reply,
      ),
    ).toBe(true);

    // Single-flight reply lock prevents double forwarding.
    store = reduceLiveChatStore(store, { type: "mark_reply_submitting", scope: WSL_UBUNTU, reply });
    expect(projectChatView(store, WSL_UBUNTU, () => {}).pending).toBeNull();

    // Superseding permission request turns r1 into a superseded receipt.
    store = reduceLiveChatStore(store, {
      type: "apply_event_frame",
      scope: WSL_UBUNTU,
      frame: makeEvent(WSL_UBUNTU, 3, {
        kind: "turn",
        turn: t1,
        update: {
          kind: "permissionRequested",
          requestId: asReq("r2"),
          toolCallId: "tool-2",
          action: "write",
          target: "b.ts",
        },
      }),
    });
    expect(selectLiveSessionState(store, WSL_UBUNTU).pending?.request.requestId).toBe("r2");
    expect(selectLiveSessionState(store, WSL_UBUNTU).turns[0]?.receipts[0]?.status).toBe(
      "superseded",
    );

    // Disconnect clears r2 into interrupted receipt.
    store = reduceLiveChatStore(store, {
      type: "disconnect_session",
      scope: WSL_UBUNTU,
      reason: "Dropped",
    });
    expect(selectLiveSessionState(store, WSL_UBUNTU).pending).toBeNull();
    expect(selectLiveSessionState(store, WSL_UBUNTU).turns[0]?.receipts[1]?.status).toBe(
      "interrupted",
    );

    // Cold snapshot with unresolved permission + unconfirmed submit + saved draft never activates pending.
    const coldSnapshot: SessionSnapshot = {
      scope: WSL_UBUNTU,
      resumeAfter: 2,
      records: [
        {
          kind: "intent",
          frame: decodeCommandFrame({
            protocolVersion: 1,
            scope: WSL_UBUNTU,
            command: {
              kind: "submit",
              turn: t1,
              mode: "send",
              text: "Unconfirmed cold submit",
              attachments: [],
            },
          }),
        },
        {
          kind: "event",
          frame: makeEvent(WSL_UBUNTU, 1, {
            kind: "turn",
            turn: t1,
            update: {
              kind: "permissionRequested",
              requestId: asReq("r-cold"),
              toolCallId: "tool-cold",
              action: "exec",
              target: "script.sh",
            },
          }),
        },
        {
          kind: "intent",
          frame: decodeCommandFrame({
            protocolVersion: 1,
            scope: WSL_UBUNTU,
            command: { kind: "saveDraft", text: "Saved cold draft" },
          }),
        },
      ],
    };
    const coldStore = reduceLiveChatStore(createLiveChatStore(), {
      type: "apply_snapshot",
      scope: WSL_UBUNTU,
      snapshot: coldSnapshot,
    });
    const coldState = selectLiveSessionState(coldStore, WSL_UBUNTU);
    expect(coldState.pending).toBeNull();
    expect(coldState.turns[0]?.receipts[0]?.status).toBe("expired");
    expect(coldState.turns[0]?.status).toBe("uncertain_delivery");
    expect(coldState.notice.kind).toBe("uncertain_delivery");
    expect(selectConversationDraft(coldStore, WSL_UBUNTU).draft).toBe("Saved cold draft");
  });

  it("AC5: classifies live IME/shortcut keys and runs the minimal fifth provider end to end", () => {
    const base: ComposerKeyInput = {
      key: "Enter",
      shiftKey: false,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      isComposing: false,
      nativeIsComposing: false,
      keyCode: 13,
    };
    const ctx = { activeTurn: true, canSteer: true, canQueue: true, hasError: true, isMac: false };
    expect(classifyLiveComposerKeyDown({ ...base, isComposing: true }, ctx)).toBe("ignore");
    expect(classifyLiveComposerKeyDown({ ...base, keyCode: 229 }, ctx)).toBe("ignore");
    expect(classifyLiveComposerKeyDown({ ...base, shiftKey: true }, ctx)).toBe("newline");
    expect(classifyLiveComposerKeyDown({ ...base, ctrlKey: true }, ctx)).toBe("steer");
    expect(classifyLiveComposerKeyDown({ ...base, metaKey: true }, { ...ctx, isMac: true })).toBe(
      "steer",
    );
    expect(classifyLiveComposerKeyDown(base, { ...ctx, activeTurn: true, canQueue: true })).toBe(
      "queue",
    );
    expect(classifyLiveComposerKeyDown(base, { ...ctx, activeTurn: false })).toBe("submit");
    expect(classifyLiveComposerKeyDown({ ...base, key: "Escape" }, ctx)).toBe("clear_error");
    expect(
      classifyLiveComposerKeyDown({ ...base, key: "Escape" }, { ...ctx, hasError: false }),
    ).toBe("stop");

    let store = createLiveChatStore();
    for (const step of fixture.minimal.steps) {
      if (step.command.kind === "submit" && step.command.turn && step.command.text !== undefined) {
        store = reduceLiveChatStore(store, {
          type: "begin_submit",
          scope: FIFTH_SCOPE,
          turn: makeTurn(step.command.turn.turnId, step.command.turn.submissionId),
          mode: "send",
          text: step.command.text,
          attachments: [],
          clearDraft: true,
        });
      }
      for (const entry of step.events) {
        store = reduceLiveChatStore(store, {
          type: "apply_event_frame",
          scope: FIFTH_SCOPE,
          frame: decodeEventFrame({ protocolVersion: 1, scope: FIFTH_SCOPE, ...entry }),
        });
      }
    }
    const fifth = selectLiveSessionState(store, FIFTH_SCOPE);
    expect(fifth.capabilities).toEqual(EMPTY_CAPABILITIES);
    expect(fifth.turns[0]?.prompt).toBe("Hello");
    expect(fifth.turns[0]?.text).toBe("Hello back");
    expect(fifth.turns[0]?.status).toBe("completed");
  });

  it("Finding 7: steering notSent keeps the running turn open, restores steer text, and accepts later text", () => {
    const [t1, steerRef] = [makeTurn("t1", "s1"), makeTurn("t1", "s2")];
    const turnEv = (seq: number, turn: TurnRef, update: unknown) =>
      makeEvent(WIN_SCOPE, seq, { kind: "turn", turn, update });
    const submit = (
      s: ReturnType<typeof createLiveChatStore>,
      turn: TurnRef,
      mode: "send" | "steer",
      text: string,
      attachments: readonly AttachmentId[],
    ) =>
      reduceLiveChatStore(s, {
        type: "begin_submit",
        scope: WIN_SCOPE,
        turn,
        mode,
        text,
        attachments,
        clearDraft: true,
      });
    let store = applyEvents(createLiveChatStore(), WIN_SCOPE, [makeReady(WIN_SCOPE, 1, FULL_CAPS)]);
    store = submit(store, t1, "send", "Original prompt", []);
    store = applyEvents(store, WIN_SCOPE, [
      turnEv(2, t1, { kind: "delivery", state: "acknowledged" }),
    ]);
    store = submit(store, steerRef, "steer", "Steer text", [asAttachment("doc-1")]);
    store = applyEvents(store, WIN_SCOPE, [
      turnEv(3, steerRef, { kind: "delivery", state: "notSent" }),
    ]);
    const st = selectLiveSessionState(store, WIN_SCOPE);
    expect(st.turns[0]).toMatchObject({
      sealed: false,
      status: "streaming",
      delivery: "acknowledged",
    });
    expect(st.activeTurn).toEqual(t1);
    expect(st.notice).toMatchObject({
      kind: "known_failure",
      messageText: "Steer text",
      attachments: ["doc-1"],
    });
    expect(selectConversationDraft(store, WIN_SCOPE).draft).toBe("Steer text");
    store = applyEvents(store, WIN_SCOPE, [
      turnEv(4, t1, { kind: "text", delta: "Still streaming" }),
      turnEv(5, t1, { kind: "completed", reason: "endTurn" }),
    ]);
    expect(selectLiveSessionState(store, WIN_SCOPE).rejectedEventCount).toBe(0);
    expect(selectLiveSessionState(store, WIN_SCOPE).turns[0]).toMatchObject({
      text: "Still streaming",
      status: "completed",
    });
  });
});
