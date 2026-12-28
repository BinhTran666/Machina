import { describe, expect, it } from "vitest";
import {
  createChatStore,
  isTurnActive,
  reduceChatStore,
  selectSessionState,
} from "../../../../src/features/chat/conversation-reducer";
import type {
  AgentEvent,
  AssistantTurnEntry,
  ChatStoreState,
  ConversationSessionState,
  PermissionRequest,
  SessionPhase,
  ToolCallRecord,
} from "../../../../src/features/chat/conversation-types";
import { toSessionKey } from "../../../../src/features/chat/session-identity";
import type { ChatSessionRef } from "../../../../src/features/chat/session-identity";

const OAK_MAIN: ChatSessionRef = { worktreeId: "oak", sessionId: "main" };
const PINE_MAIN: ChatSessionRef = { worktreeId: "pine", sessionId: "main" };
const T0 = "2026-12-27T10:00:00.000Z";
const T1 = "2026-12-27T10:00:05.000Z";

function requireTurnId(phase: SessionPhase): string {
  if (!("turnId" in phase)) {
    throw new Error(`Expected phase with turnId, received ${phase.kind}`);
  }
  return phase.turnId;
}

function requirePendingText(phase: SessionPhase): string {
  if (phase.kind !== "sending") {
    throw new Error(`Expected sending phase, received ${phase.kind}`);
  }
  return phase.pendingText;
}

function requireAssistantEntry(state: ConversationSessionState, index = 1): AssistantTurnEntry {
  const entry = state.entries[index];
  if (entry?.kind !== "assistant_turn") {
    throw new Error(`Expected assistant_turn at index ${index}, received ${entry?.kind}`);
  }
  return entry;
}

function requireToolCall(entry: AssistantTurnEntry, index: number): ToolCallRecord {
  const toolCall = entry.toolCalls[index];
  if (!toolCall) {
    throw new Error(`Expected tool call at index ${index}`);
  }
  return toolCall;
}

function requirePermissionReceipt(entry: AssistantTurnEntry, index = 0): PermissionRequest {
  const receipt = entry.permissionReceipts[index];
  if (!receipt) {
    throw new Error(`Expected permission receipt at index ${index}`);
  }
  return receipt;
}

function submitAndAccept(
  store: ChatStoreState,
  session: ChatSessionRef,
  text: string,
  timestamp = T0,
): { readonly store: ChatStoreState; readonly turnId: string } {
  let next = reduceChatStore(store, { type: "set_draft", session, draft: text });
  next = reduceChatStore(next, { type: "submit_draft", session, timestamp });
  const turnId = requireTurnId(selectSessionState(next, session).phase);
  next = reduceChatStore(next, {
    type: "apply_agent_event",
    event: { type: "send_accepted", session, turnId, timestamp },
  });
  return { store: next, turnId };
}

function makePermissionEvent(
  session: ChatSessionRef,
  turnId: string,
  requestId = `${turnId}:perm`,
  toolCallId = `${turnId}:cmd`,
): AgentEvent {
  return {
    type: "permission_requested",
    session,
    turnId,
    request: {
      requestId,
      toolCallId,
      action: "Run targeted tests",
      target: "crates/machina-acp-runtime/src/session.rs",
      rationale: "Requires explicit confirmation.",
      commandPreview: "cargo test -p machina-acp-runtime -- session::tests",
    },
    toolCall: {
      id: toolCallId,
      name: "run_command",
      kind: "command",
      target: "crates/machina-acp-runtime/src/session.rs",
      summary: "Run session tests",
      output: "",
    },
  };
}

describe("chat conversation reducer and session identity", () => {
  it("drafts remain isolated across worktrees sharing the same sessionId, case-sensitively and delimiter-safely", () => {
    const oakReview: ChatSessionRef = { worktreeId: "oak", sessionId: "review" };
    const OakMain: ChatSessionRef = { worktreeId: "Oak", sessionId: "main" };
    const slashLeft: ChatSessionRef = { worktreeId: "a/b", sessionId: "c" };
    const slashRight: ChatSessionRef = { worktreeId: "a", sessionId: "b/c" };

    expect(toSessionKey(OAK_MAIN)).not.toBe(toSessionKey(PINE_MAIN));
    expect(toSessionKey(OAK_MAIN)).not.toBe(toSessionKey(oakReview));
    expect(toSessionKey(OAK_MAIN)).not.toBe(toSessionKey(OakMain));
    expect(toSessionKey(slashLeft)).not.toBe(toSessionKey(slashRight));

    let store = createChatStore();
    const pairs: readonly (readonly [ChatSessionRef, string])[] = [
      [OAK_MAIN, "Draft in oak/main"],
      [PINE_MAIN, "Draft in pine/main"],
      [oakReview, "Draft in oak/review"],
      [OakMain, "Draft in Oak/main"],
      [slashLeft, "Draft in a/b + c"],
      [slashRight, "Draft in a + b/c"],
    ];
    for (const [session, draft] of pairs) {
      store = reduceChatStore(store, { type: "set_draft", session, draft });
    }

    expect(selectSessionState(store, OAK_MAIN).draft).toBe("Draft in oak/main");
    expect(selectSessionState(store, PINE_MAIN).draft).toBe("Draft in pine/main");
    expect(selectSessionState(store, oakReview).draft).toBe("Draft in oak/review");
    expect(selectSessionState(store, OakMain).draft).toBe("Draft in Oak/main");
    expect(selectSessionState(store, slashLeft).draft).toBe("Draft in a/b + c");
    expect(selectSessionState(store, slashRight).draft).toBe("Draft in a + b/c");
  });

  it("blank submit is rejected and rapid duplicate submission is prevented while active", () => {
    let store = createChatStore();
    for (const blank of ["", "   ", "\n\t  "]) {
      store = reduceChatStore(store, { type: "set_draft", session: OAK_MAIN, draft: blank });
      store = reduceChatStore(store, {
        type: "submit_draft",
        session: OAK_MAIN,
        timestamp: T0,
      });
      const state = selectSessionState(store, OAK_MAIN);
      expect(state.phase.kind).toBe("idle");
      expect(store.nextSequence).toBe(1);
    }

    store = reduceChatStore(store, { type: "set_draft", session: OAK_MAIN, draft: "Hello" });
    store = reduceChatStore(store, {
      type: "submit_draft",
      session: OAK_MAIN,
      timestamp: T0,
    });
    expect(store.nextSequence).toBe(2);
    expect(selectSessionState(store, OAK_MAIN).phase).toEqual({
      kind: "sending",
      turnId: "turn_1",
      pendingText: "Hello",
    });
    expect(isTurnActive(selectSessionState(store, OAK_MAIN).phase)).toBe(true);

    store = reduceChatStore(store, {
      type: "set_draft",
      session: OAK_MAIN,
      draft: "Duplicate",
    });
    store = reduceChatStore(store, {
      type: "submit_draft",
      session: OAK_MAIN,
      timestamp: T1,
    });
    expect(store.nextSequence).toBe(2);
    expect(selectSessionState(store, OAK_MAIN).draft).toBe("Duplicate");
    expect(requireTurnId(selectSessionState(store, OAK_MAIN).phase)).toBe("turn_1");

    store = reduceChatStore(store, {
      type: "apply_agent_event",
      event: { type: "send_accepted", session: OAK_MAIN, turnId: "turn_1", timestamp: T0 },
    });
    store = reduceChatStore(store, {
      type: "submit_draft",
      session: OAK_MAIN,
      timestamp: T1,
    });
    expect(store.nextSequence).toBe(2);
    expect(selectSessionState(store, OAK_MAIN).phase.kind).toBe("streaming");
  });

  it("streaming turn lifecycle tracks chunks, tools, completion, and session reset", () => {
    const started = submitAndAccept(createChatStore(), OAK_MAIN, "Run audit");
    let store = started.store;
    const { turnId } = started;

    store = reduceChatStore(store, {
      type: "apply_agent_event",
      event: { type: "assistant_chunk", session: OAK_MAIN, turnId, delta: "Starting " },
    });
    store = reduceChatStore(store, {
      type: "apply_agent_event",
      event: {
        type: "tool_started",
        session: OAK_MAIN,
        turnId,
        toolCall: {
          id: "tool_1",
          name: "read_file",
          kind: "read",
          target: "README.md",
          summary: "Read README",
          status: "running",
          output: "",
        },
      },
    });
    store = reduceChatStore(store, {
      type: "apply_agent_event",
      event: {
        type: "tool_output",
        session: OAK_MAIN,
        turnId,
        toolCallId: "tool_1",
        outputDelta: "line 1\n",
      },
    });
    store = reduceChatStore(store, {
      type: "apply_agent_event",
      event: {
        type: "tool_finished",
        session: OAK_MAIN,
        turnId,
        toolCallId: "tool_1",
        status: "completed",
        outputAppend: "done",
        durationLabel: "22 ms",
      },
    });
    store = reduceChatStore(store, {
      type: "apply_agent_event",
      event: { type: "assistant_chunk", session: OAK_MAIN, turnId, delta: "finish." },
    });
    store = reduceChatStore(store, {
      type: "apply_agent_event",
      event: { type: "turn_completed", session: OAK_MAIN, turnId, stopReason: "end_turn" },
    });

    const state = selectSessionState(store, OAK_MAIN);
    expect(state.phase.kind).toBe("completed");
    expect(state.entries).toHaveLength(2);
    expect(state.entries[0]?.id).toBe(`${turnId}:user`);
    const assistant = requireAssistantEntry(state);
    expect(assistant.id).toBe(`${turnId}:assistant`);
    expect(assistant.text).toBe("Starting finish.");
    expect(assistant.simulated).toBe(true);
    const toolCall = requireToolCall(assistant, 0);
    expect(toolCall.status).toBe("completed");
    expect(toolCall.output).toBe("line 1\ndone");
    expect(toolCall.durationLabel).toBe("22 ms");
    expect(state.sealedTurnIds).toContain(turnId);

    store = reduceChatStore(store, {
      type: "set_draft",
      session: PINE_MAIN,
      draft: "keep me",
    });
    store = reduceChatStore(store, { type: "reset_session", session: OAK_MAIN });
    expect(selectSessionState(store, OAK_MAIN).entries).toHaveLength(0);
    expect(selectSessionState(store, OAK_MAIN).phase.kind).toBe("idle");
    expect(selectSessionState(store, PINE_MAIN).draft).toBe("keep me");
  });

  it("cancel_turn restores sending draft, cancels in-flight tools and permissions, and rejects late events", () => {
    let store = createChatStore();
    store = reduceChatStore(store, {
      type: "set_draft",
      session: OAK_MAIN,
      draft: "Pending text",
    });
    store = reduceChatStore(store, {
      type: "submit_draft",
      session: OAK_MAIN,
      timestamp: T0,
    });
    const sendTurn = requireTurnId(selectSessionState(store, OAK_MAIN).phase);
    store = reduceChatStore(store, { type: "cancel_turn", session: OAK_MAIN, timestamp: T1 });
    let state = selectSessionState(store, OAK_MAIN);
    expect(state.phase.kind).toBe("cancelled");
    expect(state.draft).toBe("Pending text");
    expect(state.entries).toHaveLength(0);
    expect(state.sealedTurnIds).toContain(sendTurn);

    const stream = submitAndAccept(store, PINE_MAIN, "Stream then stop");
    store = reduceChatStore(stream.store, {
      type: "apply_agent_event",
      event: {
        type: "assistant_chunk",
        session: PINE_MAIN,
        turnId: stream.turnId,
        delta: "Partial output",
      },
    });
    store = reduceChatStore(store, {
      type: "apply_agent_event",
      event: {
        type: "tool_started",
        session: PINE_MAIN,
        turnId: stream.turnId,
        toolCall: {
          id: "t_done",
          name: "read_file",
          kind: "read",
          target: "a.ts",
          summary: "ok",
          status: "completed",
          output: "ok",
        },
      },
    });
    store = reduceChatStore(store, {
      type: "apply_agent_event",
      event: makePermissionEvent(PINE_MAIN, stream.turnId, "p_cancel", "t_wait"),
    });
    store = reduceChatStore(store, {
      type: "cancel_turn",
      session: PINE_MAIN,
      timestamp: T1,
    });

    state = selectSessionState(store, PINE_MAIN);
    expect(state.phase.kind).toBe("cancelled");
    expect(state.pendingPermission).toBeNull();
    let assistant = requireAssistantEntry(state);
    expect(assistant.text).toBe("Partial output");
    expect(assistant.status).toBe("cancelled");
    expect(assistant.stopReason).toBe("cancelled");
    expect(requireToolCall(assistant, 0).status).toBe("completed");
    expect(requireToolCall(assistant, 1).status).toBe("cancelled");
    expect(assistant.permissionReceipts).toHaveLength(1);
    expect(requirePermissionReceipt(assistant).resolution.status).toBe("cancelled");

    const lateEvents: readonly AgentEvent[] = [
      { type: "assistant_chunk", session: PINE_MAIN, turnId: stream.turnId, delta: "LATE" },
      {
        type: "tool_finished",
        session: PINE_MAIN,
        turnId: stream.turnId,
        toolCallId: "t_wait",
        status: "completed",
      },
      {
        type: "turn_completed",
        session: PINE_MAIN,
        turnId: stream.turnId,
        stopReason: "end_turn",
      },
    ];
    for (const event of lateEvents) {
      store = reduceChatStore(store, { type: "apply_agent_event", event });
    }
    store = reduceChatStore(store, {
      type: "decide_permission",
      session: PINE_MAIN,
      requestId: "p_cancel",
      decision: "allow_once",
      timestamp: T1,
    });

    state = selectSessionState(store, PINE_MAIN);
    expect(state.rejectedEventCount).toBe(4);
    expect(state.lastRejectedReason).toBeTruthy();
    assistant = requireAssistantEntry(state);
    expect(assistant.text).toBe("Partial output");
    expect(requirePermissionReceipt(assistant).resolution.status).toBe("cancelled");
  });

  it("cross-session events and permission decisions are rejected without mutating the target session", () => {
    const started = submitAndAccept(createChatStore(), OAK_MAIN, "Stay in oak");
    let store = reduceChatStore(started.store, {
      type: "apply_agent_event",
      event: makePermissionEvent(OAK_MAIN, started.turnId, "req_oak"),
    });

    store = reduceChatStore(store, {
      type: "apply_agent_event",
      event: {
        type: "assistant_chunk",
        session: PINE_MAIN,
        turnId: started.turnId,
        delta: "wrong session",
      },
    });
    store = reduceChatStore(store, {
      type: "decide_permission",
      session: PINE_MAIN,
      requestId: "req_oak",
      decision: "allow_once",
      timestamp: T1,
    });

    const oakState = selectSessionState(store, OAK_MAIN);
    const pineState = selectSessionState(store, PINE_MAIN);
    expect(oakState.rejectedEventCount).toBe(0);
    expect(oakState.pendingPermission?.requestId).toBe("req_oak");
    expect(oakState.phase.kind).toBe("waiting_for_permission");
    expect(pineState.rejectedEventCount).toBe(2);
    expect(pineState.entries).toHaveLength(0);
  });

  it("known pre-send failure preserves draft without fake sent message, and double retry submits once", () => {
    let store = createChatStore();
    store = reduceChatStore(store, {
      type: "set_draft",
      session: OAK_MAIN,
      draft: "Send safely",
    });
    store = reduceChatStore(store, {
      type: "submit_draft",
      session: OAK_MAIN,
      timestamp: T0,
    });
    const failedTurnId = requireTurnId(selectSessionState(store, OAK_MAIN).phase);
    store = reduceChatStore(store, {
      type: "apply_agent_event",
      event: {
        type: "send_failed_known",
        session: OAK_MAIN,
        turnId: failedTurnId,
        reason: "Offline",
      },
    });

    let state = selectSessionState(store, OAK_MAIN);
    expect(state.entries).toHaveLength(0);
    expect(state.draft).toBe("Send safely");
    expect(state.phase.kind).toBe("failed");
    expect(state.notice).toEqual({
      kind: "known_failure",
      failedTurnId,
      messageText: "Send safely",
      reason: "Offline",
      retryCount: 0,
    });

    store = reduceChatStore(store, {
      type: "retry_known_failure",
      session: OAK_MAIN,
      timestamp: T1,
    });
    const retryTurnId = requireTurnId(selectSessionState(store, OAK_MAIN).phase);
    const seqAfterFirstRetry = store.nextSequence;
    expect(retryTurnId).not.toBe(failedTurnId);
    expect(selectSessionState(store, OAK_MAIN).draft).toBe("");
    expect(selectSessionState(store, OAK_MAIN).notice.kind).toBe("none");

    store = reduceChatStore(store, {
      type: "retry_known_failure",
      session: OAK_MAIN,
      timestamp: T1,
    });
    state = selectSessionState(store, OAK_MAIN);
    expect(store.nextSequence).toBe(seqAfterFirstRetry);
    expect(requireTurnId(state.phase)).toBe(retryTurnId);

    // Blank draft rejected for default current_draft retry
    store = reduceChatStore(store, {
      type: "apply_agent_event",
      event: {
        type: "send_failed_known",
        session: OAK_MAIN,
        turnId: retryTurnId,
        reason: "Still offline",
      },
    });
    store = reduceChatStore(store, { type: "set_draft", session: OAK_MAIN, draft: "   " });
    const seqBeforeBlank = store.nextSequence;
    store = reduceChatStore(store, {
      type: "retry_known_failure",
      session: OAK_MAIN,
      timestamp: T1,
    });
    expect(store.nextSequence).toBe(seqBeforeBlank);
    expect(selectSessionState(store, OAK_MAIN).phase.kind).toBe("failed");

    // Default retry sends the edited draft and clears it
    store = reduceChatStore(store, {
      type: "set_draft",
      session: OAK_MAIN,
      draft: "Edited draft",
    });
    store = reduceChatStore(store, {
      type: "retry_known_failure",
      session: OAK_MAIN,
      timestamp: T1,
    });
    const editedRetryTurnId = requireTurnId(selectSessionState(store, OAK_MAIN).phase);
    expect(selectSessionState(store, OAK_MAIN).draft).toBe("");
    expect(requirePendingText(selectSessionState(store, OAK_MAIN).phase)).toBe("Edited draft");

    // Explicit source: "original" sends failed messageText while preserving newer draft
    store = reduceChatStore(store, {
      type: "apply_agent_event",
      event: {
        type: "send_failed_known",
        session: OAK_MAIN,
        turnId: editedRetryTurnId,
        reason: "Still offline",
      },
    });
    store = reduceChatStore(store, {
      type: "set_draft",
      session: OAK_MAIN,
      draft: "Newer draft",
    });
    store = reduceChatStore(store, {
      type: "retry_known_failure",
      session: OAK_MAIN,
      source: "original",
      timestamp: T1,
    });
    expect(selectSessionState(store, OAK_MAIN).draft).toBe("Newer draft");
    expect(requirePendingText(selectSessionState(store, OAK_MAIN).phase)).toBe("Edited draft");
  });

  it("uncertain delivery seals turn, never auto-resends, and restore_uncertain_draft restores without sending", () => {
    let store = createChatStore();
    store = reduceChatStore(store, {
      type: "set_draft",
      session: OAK_MAIN,
      draft: "Check delivery",
    });
    store = reduceChatStore(store, {
      type: "submit_draft",
      session: OAK_MAIN,
      timestamp: T0,
    });
    const uncertainTurnId = requireTurnId(selectSessionState(store, OAK_MAIN).phase);
    store = reduceChatStore(store, {
      type: "apply_agent_event",
      event: {
        type: "send_outcome_uncertain",
        session: OAK_MAIN,
        turnId: uncertainTurnId,
        reason: "Dropped",
      },
    });

    let state = selectSessionState(store, OAK_MAIN);
    expect(state.entries).toHaveLength(0);
    expect(state.draft).toBe("");
    expect(state.phase.kind).toBe("uncertain_delivery");
    expect(state.sealedTurnIds).toContain(uncertainTurnId);
    expect(state.notice.kind).toBe("uncertain_delivery");

    store = reduceChatStore(store, {
      type: "apply_agent_event",
      event: { type: "send_accepted", session: OAK_MAIN, turnId: uncertainTurnId, timestamp: T1 },
    });
    expect(selectSessionState(store, OAK_MAIN).rejectedEventCount).toBe(1);

    const seqBeforeRestore = store.nextSequence;
    store = reduceChatStore(store, { type: "restore_uncertain_draft", session: OAK_MAIN });
    state = selectSessionState(store, OAK_MAIN);
    expect(state.draft).toBe("Check delivery");
    expect(state.notice.kind).toBe("none");
    expect(state.phase.kind).toBe("uncertain_delivery");
    expect(store.nextSequence).toBe(seqBeforeRestore);
  });

  it("repro: restore_uncertain_draft preserves newer draft without overwriting or resending", () => {
    let store = createChatStore();
    store = reduceChatStore(store, {
      type: "set_draft",
      session: OAK_MAIN,
      draft: "Original uncertain text",
    });
    store = reduceChatStore(store, {
      type: "submit_draft",
      session: OAK_MAIN,
      timestamp: T0,
    });
    const uncertainTurnId = requireTurnId(selectSessionState(store, OAK_MAIN).phase);
    store = reduceChatStore(store, {
      type: "apply_agent_event",
      event: {
        type: "send_outcome_uncertain",
        session: OAK_MAIN,
        turnId: uncertainTurnId,
        reason: "Connection dropped",
      },
    });
    store = reduceChatStore(store, {
      type: "set_draft",
      session: OAK_MAIN,
      draft: "Newer unsent draft",
    });

    const seqBeforeRestore = store.nextSequence;
    store = reduceChatStore(store, { type: "restore_uncertain_draft", session: OAK_MAIN });
    const state = selectSessionState(store, OAK_MAIN);
    expect(state.draft).toContain("Newer unsent draft");
    expect(state.draft).toContain("Original uncertain text");
    expect(state.notice.kind).toBe("none");
    expect(state.entries).toHaveLength(0);
    expect(store.nextSequence).toBe(seqBeforeRestore);
  });

  it("repro: retry_known_failure sends edited draft by default and supports explicit original retry", () => {
    let store = createChatStore();
    store = reduceChatStore(store, {
      type: "set_draft",
      session: OAK_MAIN,
      draft: "Original failed text",
    });
    store = reduceChatStore(store, {
      type: "submit_draft",
      session: OAK_MAIN,
      timestamp: T0,
    });
    const failedTurnId = requireTurnId(selectSessionState(store, OAK_MAIN).phase);
    store = reduceChatStore(store, {
      type: "apply_agent_event",
      event: {
        type: "send_failed_known",
        session: OAK_MAIN,
        turnId: failedTurnId,
        reason: "Offline",
      },
    });
    store = reduceChatStore(store, {
      type: "set_draft",
      session: OAK_MAIN,
      draft: "Edited replacement text",
    });
    store = reduceChatStore(store, {
      type: "retry_known_failure",
      session: OAK_MAIN,
      timestamp: T1,
    });
    let state = selectSessionState(store, OAK_MAIN);
    expect(state.phase.kind).toBe("sending");
    expect(requirePendingText(state.phase)).toBe("Edited replacement text");
    expect(state.draft).toBe("");

    // Explicit source: "original" sends original text while preserving newer edited draft
    const editedTurnId = requireTurnId(state.phase);
    store = reduceChatStore(store, {
      type: "apply_agent_event",
      event: {
        type: "send_failed_known",
        session: OAK_MAIN,
        turnId: editedTurnId,
        reason: "Offline again",
      },
    });
    store = reduceChatStore(store, {
      type: "set_draft",
      session: OAK_MAIN,
      draft: "Keep this edit",
    });
    store = reduceChatStore(store, {
      type: "retry_known_failure",
      session: OAK_MAIN,
      source: "original",
      timestamp: T1,
    });
    state = selectSessionState(store, OAK_MAIN);
    expect(state.phase.kind).toBe("sending");
    expect(requirePendingText(state.phase)).toBe("Edited replacement text");
    expect(state.draft).toBe("Keep this edit");
  });

  it("permission allow_once grants once, while stale clicks, deny, and dismiss enforce invariants", () => {
    const allowRun = submitAndAccept(createChatStore(), OAK_MAIN, "Allow test");
    let store = reduceChatStore(allowRun.store, {
      type: "apply_agent_event",
      event: makePermissionEvent(OAK_MAIN, allowRun.turnId, "req_1", "cmd_1"),
    });
    store = reduceChatStore(store, {
      type: "decide_permission",
      session: OAK_MAIN,
      requestId: "wrong_req",
      decision: "allow_once",
      timestamp: T1,
    });
    expect(selectSessionState(store, OAK_MAIN).rejectedEventCount).toBe(1);
    expect(selectSessionState(store, OAK_MAIN).phase.kind).toBe("waiting_for_permission");

    store = reduceChatStore(store, {
      type: "decide_permission",
      session: OAK_MAIN,
      requestId: "req_1",
      decision: "allow_once",
      timestamp: T1,
    });
    const state = selectSessionState(store, OAK_MAIN);
    expect(state.phase.kind).toBe("streaming");
    expect(state.pendingPermission).toBeNull();
    const assistant = requireAssistantEntry(state);
    expect(requireToolCall(assistant, 0).status).toBe("running");
    expect(requirePermissionReceipt(assistant).resolution.status).toBe("allowed");

    store = reduceChatStore(store, {
      type: "decide_permission",
      session: OAK_MAIN,
      requestId: "req_1",
      decision: "allow_once",
      timestamp: T1,
    });
    expect(selectSessionState(store, OAK_MAIN).rejectedEventCount).toBe(2);
    expect(
      requireAssistantEntry(selectSessionState(store, OAK_MAIN)).permissionReceipts,
    ).toHaveLength(1);

    const denialCases = [
      ["deny", "denied", "permission_denied"],
      ["dismiss", "dismissed", "permission_dismissed"],
    ] as const;
    for (const [decision, expectedStatus, expectedStop] of denialCases) {
      const run = submitAndAccept(createChatStore(), PINE_MAIN, `Test ${decision}`);
      let s = reduceChatStore(run.store, {
        type: "apply_agent_event",
        event: makePermissionEvent(PINE_MAIN, run.turnId, `req_${decision}`, `cmd_${decision}`),
      });
      s = reduceChatStore(s, {
        type: "decide_permission",
        session: PINE_MAIN,
        requestId: `req_${decision}`,
        decision,
        timestamp: T1,
      });
      s = reduceChatStore(s, {
        type: "apply_agent_event",
        event: { type: "assistant_chunk", session: PINE_MAIN, turnId: run.turnId, delta: "LATE" },
      });
      const st = selectSessionState(s, PINE_MAIN);
      expect(st.phase.kind).toBe("completed");
      expect(st.pendingPermission).toBeNull();
      expect(st.sealedTurnIds).toContain(run.turnId);
      const reply = requireAssistantEntry(st);
      expect(reply.stopReason).toBe(expectedStop);
      expect(requireToolCall(reply, 0).status).toBe(expectedStatus);
      expect(requirePermissionReceipt(reply).resolution.status).toBe(expectedStatus);
      expect(reply.text).toMatch(new RegExp(`Simulated permission ${expectedStatus}`));
      expect(st.rejectedEventCount).toBe(1);
    }
  });
});
