import { describe, expect, it } from "vitest";
import {
  createChatStore,
  reduceChatStore,
  selectSessionState,
} from "../../../../src/features/chat/conversation-reducer";
import type {
  AgentEvent,
  AssistantTurnEntry,
  ChatAction,
  ConversationSessionState,
  PermissionRequest,
  SessionPhase,
  ToolCallRecord,
} from "../../../../src/features/chat/conversation-types";
import { createInitialDemoSessions, DEMO_SESSIONS } from "../../../../src/features/chat/demo-seed";
import {
  classifyComposerKeyDown,
  isBlankMessage,
} from "../../../../src/features/chat/keyboard-submission";
import type { ComposerKeyInput } from "../../../../src/features/chat/keyboard-submission";
import { parseMarkdownBlocks } from "../../../../src/features/chat/markdown-blocks";
import type { InlineSegment, MarkdownBlock } from "../../../../src/features/chat/markdown-blocks";
import type { ChatSessionRef } from "../../../../src/features/chat/session-identity";
import {
  createLateChunkEvent,
  createSimulatedAgentDriver,
  planSimulatedTurn,
} from "../../../../src/features/chat/simulated-agent";

const OAK_MAIN: ChatSessionRef = { worktreeId: "oak", sessionId: "main" };
const OAK_REVIEW: ChatSessionRef = { worktreeId: "oak", sessionId: "review" };
const PINE_MAIN: ChatSessionRef = { worktreeId: "pine", sessionId: "main" };
const T0 = "2026-12-27T10:00:00.000Z";
const T1 = "2026-12-27T10:00:05.000Z";

function requireTurnId(phase: SessionPhase): string {
  if (!("turnId" in phase)) {
    throw new Error(`Expected phase with turnId, received ${phase.kind}`);
  }
  return phase.turnId;
}

function requireAssistantEntry(state: ConversationSessionState, index: number): AssistantTurnEntry {
  const entry = state.entries[index];
  if (entry?.kind !== "assistant_turn") {
    throw new Error(`Expected assistant_turn at index ${index}, received ${entry?.kind}`);
  }
  return entry;
}

function requireLastAssistantEntry(state: ConversationSessionState): AssistantTurnEntry {
  const entry = state.entries.at(-1);
  if (entry?.kind !== "assistant_turn") {
    throw new Error(`Expected last entry to be assistant_turn, received ${entry?.kind}`);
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

function requirePermission(state: ConversationSessionState): PermissionRequest {
  if (!state.pendingPermission) {
    throw new Error("Expected a pending permission request");
  }
  return state.pendingPermission;
}

function requirePermissionReceipt(entry: AssistantTurnEntry, index = 0): PermissionRequest {
  const receipt = entry.permissionReceipts[index];
  if (!receipt) {
    throw new Error(`Expected permission receipt at index ${index}`);
  }
  return receipt;
}

function requireHeadingBlock(
  blocks: readonly MarkdownBlock[],
  index: number,
): Extract<MarkdownBlock, { readonly kind: "heading" }> {
  const block = blocks[index];
  if (block?.kind !== "heading") {
    throw new Error(`Expected heading block at index ${index}, received ${block?.kind}`);
  }
  return block;
}

function requireListBlock(
  blocks: readonly MarkdownBlock[],
  index: number,
): Extract<MarkdownBlock, { readonly kind: "list" }> {
  const block = blocks[index];
  if (block?.kind !== "list") {
    throw new Error(`Expected list block at index ${index}, received ${block?.kind}`);
  }
  return block;
}

function requireCodeBlock(
  blocks: readonly MarkdownBlock[],
  index: number,
): Extract<MarkdownBlock, { readonly kind: "code" }> {
  const block = blocks[index];
  if (block?.kind !== "code") {
    throw new Error(`Expected code block at index ${index}, received ${block?.kind}`);
  }
  return block;
}

function requireSegment(segments: readonly InlineSegment[], index: number): InlineSegment {
  const segment = segments[index];
  if (!segment) {
    throw new Error(`Expected inline segment at index ${index}`);
  }
  return segment;
}

function makeDriverHarness(initialSessions: readonly ConversationSessionState[] = []) {
  let store = createChatStore(initialSessions);
  const driver = createSimulatedAgentDriver({
    dispatch: (action: ChatAction) => {
      store = reduceChatStore(store, action);
    },
  });
  driver.setPlaybackMode("stepped");
  return {
    getStore: () => store,
    dispatch: (action: ChatAction) => {
      store = reduceChatStore(store, action);
    },
    driver,
  };
}

describe("chat driver, keyboard submission, markdown parsing, and host interruption", () => {
  it("keyboard-submission classifies Enter, Shift+Enter, modifiers, IME, and blank text safely", () => {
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
    expect(classifyComposerKeyDown(base)).toBe("submit");
    expect(classifyComposerKeyDown({ ...base, shiftKey: true })).toBe("newline");
    expect(classifyComposerKeyDown({ ...base, altKey: true })).toBe("ignore");
    expect(classifyComposerKeyDown({ ...base, ctrlKey: true })).toBe("ignore");
    expect(classifyComposerKeyDown({ ...base, metaKey: true })).toBe("ignore");
    expect(classifyComposerKeyDown({ ...base, isComposing: true })).toBe("ignore");
    expect(classifyComposerKeyDown({ ...base, nativeIsComposing: true })).toBe("ignore");
    expect(classifyComposerKeyDown({ ...base, keyCode: 229 })).toBe("ignore");
    expect(classifyComposerKeyDown({ ...base, key: "a" })).toBe("ignore");
    expect(isBlankMessage("")).toBe(true);
    expect(isBlankMessage(" \n\t ")).toBe(true);
    expect(isBlankMessage("hi")).toBe(false);
  });

  it("markdown-blocks parses safe blocks, unclosed fences, and keeps raw HTML literal", () => {
    const sample = [
      "# Heading",
      "",
      "- **bold** and `code`",
      "- <script>alert(1)</script> <img src=x onerror=alert(1)> javascript:alert(1)",
      "",
      "```ts",
      "const x = 1;",
      "```",
      "",
      "```rust",
      "fn streaming() {",
    ].join("\n");

    const blocks = parseMarkdownBlocks(sample, "m1");
    const heading = requireHeadingBlock(blocks, 0);
    expect(heading.level).toBe(1);

    const list = requireListBlock(blocks, 1);
    const firstItem = list.items[0];
    const secondItem = list.items[1];
    if (!firstItem || !secondItem) {
      throw new Error("Expected two list items");
    }
    expect(requireSegment(firstItem.segments, 0).kind).toBe("strong");
    expect(requireSegment(firstItem.segments, 2).kind).toBe("code");
    const rawHtmlSegment = requireSegment(secondItem.segments, 0);
    expect(rawHtmlSegment.kind).toBe("text");
    expect(rawHtmlSegment.text).toBe(
      "<script>alert(1)</script> <img src=x onerror=alert(1)> javascript:alert(1)",
    );

    const closedCode = requireCodeBlock(blocks, 2);
    expect(closedCode.closed).toBe(true);

    const openCode = requireCodeBlock(blocks, 3);
    expect(openCode.language).toBe("rust");
    expect(openCode.closed).toBe(false);
  });

  it("simulated-agent stepped driver covers permission, long_stream cancel, failure modes, and demo seed", () => {
    const initial = createInitialDemoSessions();
    expect(DEMO_SESSIONS).toHaveLength(3);
    expect(initial[0]?.entries).toHaveLength(0);
    const oakReview = initial[1];
    const pineInitial = initial[2];
    if (!oakReview || !pineInitial) {
      throw new Error("Expected seeded oak/review and pine/main sessions");
    }
    expect(oakReview.entries).toHaveLength(8);
    expect(
      requireAssistantEntry(oakReview, 5)
        .text.split("\n")
        .some((line) => line.length > 120),
    ).toBe(true);
    expect(requirePermissionReceipt(requireAssistantEntry(oakReview, 7)).resolution.status).toBe(
      "allowed",
    );
    expect(pineInitial.entries).toHaveLength(2);

    const harness = makeDriverHarness(initial);
    try {
      // 1. auto mode on pine/main (1 completed turn) triggers tool_permission; deny seals it
      harness.dispatch({ type: "set_draft", session: PINE_MAIN, draft: "Check status" });
      harness.dispatch({ type: "submit_draft", session: PINE_MAIN, timestamp: T0 });
      const permTurnId = requireTurnId(selectSessionState(harness.getStore(), PINE_MAIN).phase);
      const permScript = planSimulatedTurn({
        session: PINE_MAIN,
        turnId: permTurnId,
        promptText: "Check status",
        mode: "auto",
        completedTurnCount: 1,
        timestamp: T0,
      });
      harness.driver.startTurn(permScript);
      harness.driver.completeImmediately(PINE_MAIN);
      let pine = selectSessionState(harness.getStore(), PINE_MAIN);
      expect(pine.phase.kind).toBe("waiting_for_permission");
      harness.dispatch({
        type: "decide_permission",
        session: PINE_MAIN,
        requestId: requirePermission(pine).requestId,
        decision: "deny",
        timestamp: T1,
      });
      harness.driver.cancel(PINE_MAIN);
      pine = selectSessionState(harness.getStore(), PINE_MAIN);
      expect(pine.phase.kind).toBe("completed");
      expect(requireAssistantEntry(pine, 3).stopReason).toBe("permission_denied");

      // 2. tool_permission + allow_once + resumeAfterAllow + completeImmediately
      harness.dispatch({ type: "set_draft", session: OAK_MAIN, draft: "run tests" });
      harness.dispatch({ type: "submit_draft", session: OAK_MAIN, timestamp: T0 });
      const allowTurnId = requireTurnId(selectSessionState(harness.getStore(), OAK_MAIN).phase);
      harness.driver.startTurn(
        planSimulatedTurn({
          session: OAK_MAIN,
          turnId: allowTurnId,
          promptText: "run tests",
          mode: "tool_permission",
          completedTurnCount: 0,
          timestamp: T0,
        }),
      );
      harness.driver.completeImmediately(OAK_MAIN);
      let oak = selectSessionState(harness.getStore(), OAK_MAIN);
      harness.dispatch({
        type: "decide_permission",
        session: OAK_MAIN,
        requestId: requirePermission(oak).requestId,
        decision: "allow_once",
        timestamp: T1,
      });
      harness.driver.resumeAfterAllow(OAK_MAIN, allowTurnId);
      harness.driver.completeImmediately(OAK_MAIN);
      oak = selectSessionState(harness.getStore(), OAK_MAIN);
      expect(oak.phase.kind).toBe("completed");
      const completedTool = requireToolCall(requireAssistantEntry(oak, 1), 0);
      expect(completedTool.status).toBe("completed");
      expect(completedTool.durationLabel).toBe("180 ms");

      // 3. long_stream + cancel + late chunk rejection
      harness.dispatch({ type: "set_draft", session: OAK_MAIN, draft: "explain" });
      harness.dispatch({ type: "submit_draft", session: OAK_MAIN, timestamp: T0 });
      const streamTurnId = requireTurnId(selectSessionState(harness.getStore(), OAK_MAIN).phase);
      const streamScript = planSimulatedTurn({
        session: OAK_MAIN,
        turnId: streamTurnId,
        promptText: "explain",
        mode: "long_stream",
        completedTurnCount: 1,
        timestamp: T0,
      });
      expect(
        streamScript.beforePermissionSteps.filter((s) => s.type === "assistant_chunk").length,
      ).toBeGreaterThanOrEqual(10);
      harness.driver.startTurn(streamScript);
      expect(harness.driver.stepNext(OAK_MAIN)).toBe(true);
      expect(harness.driver.stepNext(OAK_MAIN)).toBe(true);
      harness.driver.cancel(OAK_MAIN);
      harness.dispatch({ type: "cancel_turn", session: OAK_MAIN, timestamp: T1 });
      expect(harness.driver.getPendingCount(OAK_MAIN)).toBe(0);
      harness.dispatch({
        type: "apply_agent_event",
        event: createLateChunkEvent(OAK_MAIN, streamTurnId),
      });
      oak = selectSessionState(harness.getStore(), OAK_MAIN);
      expect(oak.phase.kind).toBe("cancelled");
      expect(oak.rejectedEventCount).toBe(1);

      // 4. known_failure and uncertain_delivery
      harness.dispatch({ type: "set_draft", session: OAK_REVIEW, draft: "fail me" });
      harness.dispatch({ type: "submit_draft", session: OAK_REVIEW, timestamp: T0 });
      const failTurnId = requireTurnId(selectSessionState(harness.getStore(), OAK_REVIEW).phase);
      harness.driver.startTurn(
        planSimulatedTurn({
          session: OAK_REVIEW,
          turnId: failTurnId,
          promptText: "fail me",
          mode: "known_failure",
          completedTurnCount: 4,
          timestamp: T0,
        }),
      );
      expect(selectSessionState(harness.getStore(), OAK_REVIEW).notice.kind).toBe("known_failure");

      harness.dispatch({ type: "set_draft", session: OAK_REVIEW, draft: "uncertain" });
      harness.dispatch({ type: "submit_draft", session: OAK_REVIEW, timestamp: T0 });
      const uncTurnId = requireTurnId(selectSessionState(harness.getStore(), OAK_REVIEW).phase);
      harness.driver.startTurn(
        planSimulatedTurn({
          session: OAK_REVIEW,
          turnId: uncTurnId,
          promptText: "uncertain",
          mode: "uncertain_delivery",
          completedTurnCount: 4,
          timestamp: T0,
        }),
      );
      expect(selectSessionState(harness.getStore(), OAK_REVIEW).notice.kind).toBe(
        "uncertain_delivery",
      );
    } finally {
      harness.driver.dispose();
    }
  });

  it("driver cancel + interrupt_sessions isolates healthy session, edited retry, and non-destructive restore", () => {
    const harness = makeDriverHarness();
    try {
      // 1. Interrupt pine stream while oak has a pending permission and queued afterAllow steps
      harness.dispatch({ type: "set_draft", session: PINE_MAIN, draft: "stream disconnect" });
      harness.dispatch({ type: "submit_draft", session: PINE_MAIN, timestamp: T0 });
      const streamTurnId = requireTurnId(selectSessionState(harness.getStore(), PINE_MAIN).phase);
      harness.driver.startTurn(
        planSimulatedTurn({
          session: PINE_MAIN,
          turnId: streamTurnId,
          promptText: "stream disconnect",
          mode: "long_stream",
          completedTurnCount: 0,
          timestamp: T0,
        }),
      );
      harness.dispatch({ type: "set_draft", session: OAK_MAIN, draft: "oak approval" });
      harness.dispatch({ type: "submit_draft", session: OAK_MAIN, timestamp: T0 });
      const oakTurnId = requireTurnId(selectSessionState(harness.getStore(), OAK_MAIN).phase);
      harness.driver.startTurn(
        planSimulatedTurn({
          session: OAK_MAIN,
          turnId: oakTurnId,
          promptText: "oak approval",
          mode: "tool_permission",
          completedTurnCount: 0,
          timestamp: T0,
        }),
      );
      harness.driver.completeImmediately(OAK_MAIN);
      const oakPerm = requirePermission(selectSessionState(harness.getStore(), OAK_MAIN));

      expect(harness.driver.stepNext(PINE_MAIN)).toBe(true);
      expect(harness.driver.getPendingCount(PINE_MAIN)).toBeGreaterThan(0);
      harness.driver.cancel(PINE_MAIN);
      harness.dispatch({ type: "interrupt_sessions", sessions: [PINE_MAIN], timestamp: T1 });
      expect(harness.driver.getPendingCount(PINE_MAIN)).toBe(0);
      harness.dispatch({
        type: "apply_agent_event",
        event: createLateChunkEvent(PINE_MAIN, streamTurnId),
      });
      const pine = selectSessionState(harness.getStore(), PINE_MAIN);
      expect(pine.phase.kind).toBe("cancelled");
      expect(pine.rejectedEventCount).toBe(1);

      expect(selectSessionState(harness.getStore(), OAK_MAIN).phase.kind).toBe(
        "waiting_for_permission",
      );
      harness.dispatch({
        type: "decide_permission",
        session: OAK_MAIN,
        requestId: oakPerm.requestId,
        decision: "allow_once",
        timestamp: T1,
      });
      harness.driver.resumeAfterAllow(OAK_MAIN, oakTurnId);
      harness.driver.completeImmediately(OAK_MAIN);
      expect(selectSessionState(harness.getStore(), OAK_MAIN).phase.kind).toBe("completed");

      // 2. Known failure -> edit draft -> default retry sends edited draft
      harness.dispatch({ type: "set_draft", session: OAK_MAIN, draft: "first attempt" });
      harness.dispatch({ type: "submit_draft", session: OAK_MAIN, timestamp: T0 });
      const failTurnId = requireTurnId(selectSessionState(harness.getStore(), OAK_MAIN).phase);
      harness.driver.startTurn(
        planSimulatedTurn({
          session: OAK_MAIN,
          turnId: failTurnId,
          promptText: "first attempt",
          mode: "known_failure",
          completedTurnCount: 1,
          timestamp: T0,
        }),
      );
      harness.dispatch({ type: "set_draft", session: OAK_MAIN, draft: "edited attempt" });
      harness.dispatch({ type: "retry_known_failure", session: OAK_MAIN, timestamp: T1 });
      const retryPhase = selectSessionState(harness.getStore(), OAK_MAIN).phase;
      if (retryPhase.kind !== "sending") {
        throw new Error(`Expected sending phase after retry, received ${retryPhase.kind}`);
      }
      expect(retryPhase.pendingText).toBe("edited attempt");
      harness.driver.startTurn(
        planSimulatedTurn({
          session: OAK_MAIN,
          turnId: retryPhase.turnId,
          promptText: retryPhase.pendingText,
          mode: "auto",
          completedTurnCount: 1,
          timestamp: T1,
        }),
      );
      harness.driver.completeImmediately(OAK_MAIN);
      expect(selectSessionState(harness.getStore(), OAK_MAIN).entries[2]?.text).toBe(
        "edited attempt",
      );

      // 3. Uncertain delivery -> new draft -> restore preserves both without sending
      harness.dispatch({ type: "set_draft", session: OAK_REVIEW, draft: "maybe sent" });
      harness.dispatch({ type: "submit_draft", session: OAK_REVIEW, timestamp: T0 });
      const uncTurnId = requireTurnId(selectSessionState(harness.getStore(), OAK_REVIEW).phase);
      harness.driver.startTurn(
        planSimulatedTurn({
          session: OAK_REVIEW,
          turnId: uncTurnId,
          promptText: "maybe sent",
          mode: "uncertain_delivery",
          completedTurnCount: 0,
          timestamp: T0,
        }),
      );
      harness.dispatch({ type: "set_draft", session: OAK_REVIEW, draft: "newer note" });
      harness.dispatch({ type: "restore_uncertain_draft", session: OAK_REVIEW });
      const rev = selectSessionState(harness.getStore(), OAK_REVIEW);
      expect(rev.draft).toBe("newer note\n\nmaybe sent");
      expect(rev.notice.kind).toBe("none");
      expect(harness.driver.getPendingCount(OAK_REVIEW)).toBe(0);
    } finally {
      harness.driver.dispose();
    }
  });

  it("interrupt_sessions seals sending, cancels streaming/permission, and isolates healthy/case-variant sessions", () => {
    const d = (store: ReturnType<typeof createChatStore>, action: ChatAction) =>
      reduceChatStore(store, action);
    const UPPER_PINE: ChatSessionRef = { worktreeId: "Pine", sessionId: "main" };
    const idle = createChatStore();
    expect(d(idle, { type: "interrupt_sessions", sessions: [OAK_MAIN], timestamp: T1 })).toBe(idle);

    let s = d(idle, { type: "set_draft", session: OAK_MAIN, draft: "Before loss" });
    s = d(s, { type: "submit_draft", session: OAK_MAIN, timestamp: T0 });
    const sendTurnId = requireTurnId(selectSessionState(s, OAK_MAIN).phase);
    s = d(s, { type: "set_draft", session: OAK_MAIN, draft: "Keep typed draft" });
    s = d(s, {
      type: "interrupt_sessions",
      sessions: [OAK_MAIN],
      timestamp: T1,
      reason: "Relay lost",
    });
    let st = selectSessionState(s, OAK_MAIN);
    expect(st.phase.kind).toBe("uncertain_delivery");
    expect(st.draft).toBe("Keep typed draft");
    if (st.notice.kind !== "uncertain_delivery") {
      throw new Error(`Expected uncertain_delivery notice, received ${st.notice.kind}`);
    }
    expect(st.notice.reason).toBe("Relay lost");
    expect(st.sealedTurnIds).toContain(sendTurnId);
    s = d(s, {
      type: "apply_agent_event",
      event: { type: "send_accepted", session: OAK_MAIN, turnId: sendTurnId, timestamp: T1 },
    });
    expect(selectSessionState(s, OAK_MAIN).rejectedEventCount).toBe(1);

    const accept = (
      store: ReturnType<typeof createChatStore>,
      session: ChatSessionRef,
      text: string,
    ) => {
      let next = d(store, { type: "set_draft", session, draft: text });
      next = d(next, { type: "submit_draft", session, timestamp: T0 });
      const turnId = requireTurnId(selectSessionState(next, session).phase);
      next = d(next, {
        type: "apply_agent_event",
        event: { type: "send_accepted", session, turnId, timestamp: T0 },
      });
      return { store: next, turnId };
    };
    const permEvent = (
      session: ChatSessionRef,
      turnId: string,
      requestId: string,
      toolCallId: string,
    ): AgentEvent => ({
      type: "permission_requested",
      session,
      turnId,
      request: {
        requestId,
        toolCallId,
        action: "Run tests",
        target: "session.rs",
        rationale: "Confirm.",
      },
      toolCall: {
        id: toolCallId,
        name: "run_command",
        kind: "command",
        target: "session.rs",
        summary: "Tests",
        output: "",
      },
    });

    const stream = accept(s, PINE_MAIN, "Stream loss");
    s = d(stream.store, {
      type: "apply_agent_event",
      event: { type: "assistant_chunk", session: PINE_MAIN, turnId: stream.turnId, delta: "Half" },
    });
    s = d(s, { type: "interrupt_sessions", sessions: [PINE_MAIN], timestamp: T1 });
    st = selectSessionState(s, PINE_MAIN);
    expect(st.phase.kind).toBe("cancelled");
    expect(requireAssistantEntry(st, 1).text).toBe("Half");
    expect(
      selectSessionState(
        d(s, {
          type: "apply_agent_event",
          event: {
            type: "assistant_chunk",
            session: PINE_MAIN,
            turnId: stream.turnId,
            delta: "LATE",
          },
        }),
        PINE_MAIN,
      ).rejectedEventCount,
    ).toBe(1);

    const oakPerm = accept(s, OAK_MAIN, "Healthy oak");
    s = d(oakPerm.store, {
      type: "apply_agent_event",
      event: permEvent(OAK_MAIN, oakPerm.turnId, "p_oak", "t_oak"),
    });
    const upperPinePerm = accept(s, UPPER_PINE, "Case variant Pine");
    s = d(upperPinePerm.store, {
      type: "apply_agent_event",
      event: permEvent(UPPER_PINE, upperPinePerm.turnId, "p_upper", "t_upper"),
    });
    const pinePerm = accept(s, PINE_MAIN, "Affected pine");
    s = d(pinePerm.store, {
      type: "apply_agent_event",
      event: permEvent(PINE_MAIN, pinePerm.turnId, "p_pine", "t_pine"),
    });
    s = d(s, { type: "interrupt_sessions", sessions: [PINE_MAIN], timestamp: T1 });
    st = selectSessionState(s, PINE_MAIN);
    expect(st.phase.kind).toBe("cancelled");
    expect(st.pendingPermission).toBeNull();
    expect(requirePermissionReceipt(requireLastAssistantEntry(st)).resolution.status).toBe(
      "cancelled",
    );
    expect(
      selectSessionState(
        d(s, {
          type: "decide_permission",
          session: PINE_MAIN,
          requestId: "p_pine",
          decision: "allow_once",
          timestamp: T1,
        }),
        PINE_MAIN,
      ).phase.kind,
    ).toBe("cancelled");
    expect(selectSessionState(s, OAK_MAIN).phase.kind).toBe("waiting_for_permission");
    expect(selectSessionState(s, UPPER_PINE).phase.kind).toBe("waiting_for_permission");
    s = d(s, {
      type: "decide_permission",
      session: OAK_MAIN,
      requestId: "p_oak",
      decision: "allow_once",
      timestamp: T1,
    });
    expect(selectSessionState(s, OAK_MAIN).phase.kind).toBe("streaming");
    s = d(s, {
      type: "decide_permission",
      session: OAK_MAIN,
      requestId: "p_oak",
      decision: "allow_once",
      timestamp: T1,
    });
    expect(
      requireLastAssistantEntry(selectSessionState(s, OAK_MAIN)).permissionReceipts,
    ).toHaveLength(1);
  });
});
