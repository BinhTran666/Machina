import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { createServer } from "vite";

const DESKTOP_ROOT = path.resolve("apps/desktop");
const OAK_MAIN = { worktreeId: "oak", sessionId: "main" };
const OAK_REVIEW = { worktreeId: "oak", sessionId: "review" };
const PINE_MAIN = { worktreeId: "pine", sessionId: "main" };
const T0 = "2026-12-27T10:00:00.000Z";
const T1 = "2026-12-27T10:00:05.000Z";

async function loadModules() {
  const server = await createServer({
    root: DESKTOP_ROOT,
    logLevel: "error",
    server: { middlewareMode: true },
    appType: "custom",
  });
  try {
    const [reducer, keyboard, markdown, seed, agent] = await Promise.all([
      server.ssrLoadModule("/src/features/chat/conversation-reducer.ts"),
      server.ssrLoadModule("/src/features/chat/keyboard-submission.ts"),
      server.ssrLoadModule("/src/features/chat/markdown-blocks.ts"),
      server.ssrLoadModule("/src/features/chat/demo-seed.ts"),
      server.ssrLoadModule("/src/features/chat/simulated-agent.ts"),
    ]);
    return { server, reducer, keyboard, markdown, seed, agent };
  } catch (error) {
    await server.close();
    throw error;
  }
}

function makeDriverHarness(reducer, agent, initialSessions = []) {
  let store = reducer.createChatStore(initialSessions);
  const driver = agent.createSimulatedAgentDriver({
    dispatch: (action) => {
      store = reducer.reduceChatStore(store, action);
    },
  });
  driver.setPlaybackMode("stepped");
  return {
    getStore: () => store,
    dispatch: (action) => {
      store = reducer.reduceChatStore(store, action);
    },
    driver,
  };
}

test("keyboard-submission classifies Enter, Shift+Enter, modifiers, IME, and blank text safely", async (t) => {
  const { server, keyboard } = await loadModules();
  t.after(() => server.close());

  const base = {
    key: "Enter",
    shiftKey: false,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    isComposing: false,
    nativeIsComposing: false,
    keyCode: 13,
  };
  assert.equal(keyboard.classifyComposerKeyDown(base), "submit");
  assert.equal(keyboard.classifyComposerKeyDown({ ...base, shiftKey: true }), "newline");
  assert.equal(keyboard.classifyComposerKeyDown({ ...base, altKey: true }), "ignore");
  assert.equal(keyboard.classifyComposerKeyDown({ ...base, ctrlKey: true }), "ignore");
  assert.equal(keyboard.classifyComposerKeyDown({ ...base, metaKey: true }), "ignore");
  assert.equal(keyboard.classifyComposerKeyDown({ ...base, isComposing: true }), "ignore");
  assert.equal(keyboard.classifyComposerKeyDown({ ...base, nativeIsComposing: true }), "ignore");
  assert.equal(keyboard.classifyComposerKeyDown({ ...base, keyCode: 229 }), "ignore");
  assert.equal(keyboard.classifyComposerKeyDown({ ...base, key: "a" }), "ignore");
  assert.equal(keyboard.isBlankMessage(""), true);
  assert.equal(keyboard.isBlankMessage(" \n\t "), true);
  assert.equal(keyboard.isBlankMessage("hi"), false);
});

test("markdown-blocks parses safe blocks, unclosed fences, and keeps raw HTML literal", async (t) => {
  const { server, markdown } = await loadModules();
  t.after(() => server.close());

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

  const blocks = markdown.parseMarkdownBlocks(sample, "m1");
  assert.equal(blocks[0].kind, "heading");
  assert.equal(blocks[0].level, 1);
  assert.equal(blocks[1].kind, "list");
  assert.equal(blocks[1].items[0].segments[0].kind, "strong");
  assert.equal(blocks[1].items[0].segments[2].kind, "code");
  assert.equal(blocks[1].items[1].segments[0].kind, "text");
  assert.equal(
    blocks[1].items[1].segments[0].text,
    "<script>alert(1)</script> <img src=x onerror=alert(1)> javascript:alert(1)",
  );
  assert.equal(blocks[2].kind, "code");
  assert.equal(blocks[2].closed, true);
  assert.equal(blocks[3].kind, "code");
  assert.equal(blocks[3].language, "rust");
  assert.equal(blocks[3].closed, false);
});

test("simulated-agent stepped driver covers permission, long_stream cancel, failure modes, and demo seed", async (t) => {
  const { server, reducer, seed, agent } = await loadModules();
  t.after(() => server.close());

  const initial = seed.createInitialDemoSessions();
  assert.equal(seed.DEMO_SESSIONS.length, 3);
  assert.equal(initial[0].entries.length, 0);
  assert.equal(initial[1].entries.length, 8);
  assert.ok(initial[1].entries[5].text.split("\n").some((line) => line.length > 120));
  assert.equal(initial[1].entries[7].permissionReceipts[0].resolution.status, "allowed");
  assert.equal(initial[2].entries.length, 2);

  const harness = makeDriverHarness(reducer, agent, initial);
  t.after(() => harness.driver.dispose());

  // 1. auto mode on pine/main (1 completed turn) triggers tool_permission; deny seals it
  harness.dispatch({ type: "set_draft", session: PINE_MAIN, draft: "Check status" });
  harness.dispatch({ type: "submit_draft", session: PINE_MAIN, timestamp: T0 });
  const permTurnId = reducer.selectSessionState(harness.getStore(), PINE_MAIN).phase.turnId;
  const permScript = agent.planSimulatedTurn({
    session: PINE_MAIN,
    turnId: permTurnId,
    promptText: "Check status",
    mode: "auto",
    completedTurnCount: 1,
    timestamp: T0,
  });
  harness.driver.startTurn(permScript);
  harness.driver.completeImmediately(PINE_MAIN);
  let pine = reducer.selectSessionState(harness.getStore(), PINE_MAIN);
  assert.equal(pine.phase.kind, "waiting_for_permission");
  harness.dispatch({
    type: "decide_permission",
    session: PINE_MAIN,
    requestId: pine.pendingPermission.requestId,
    decision: "deny",
    timestamp: T1,
  });
  harness.driver.cancel(PINE_MAIN);
  pine = reducer.selectSessionState(harness.getStore(), PINE_MAIN);
  assert.equal(pine.phase.kind, "completed");
  assert.equal(pine.entries[3].stopReason, "permission_denied");

  // 2. tool_permission + allow_once + resumeAfterAllow + completeImmediately
  harness.dispatch({ type: "set_draft", session: OAK_MAIN, draft: "run tests" });
  harness.dispatch({ type: "submit_draft", session: OAK_MAIN, timestamp: T0 });
  const allowTurnId = reducer.selectSessionState(harness.getStore(), OAK_MAIN).phase.turnId;
  harness.driver.startTurn(
    agent.planSimulatedTurn({
      session: OAK_MAIN,
      turnId: allowTurnId,
      promptText: "run tests",
      mode: "tool_permission",
      completedTurnCount: 0,
      timestamp: T0,
    }),
  );
  harness.driver.completeImmediately(OAK_MAIN);
  let oak = reducer.selectSessionState(harness.getStore(), OAK_MAIN);
  harness.dispatch({
    type: "decide_permission",
    session: OAK_MAIN,
    requestId: oak.pendingPermission.requestId,
    decision: "allow_once",
    timestamp: T1,
  });
  harness.driver.resumeAfterAllow(OAK_MAIN, allowTurnId);
  harness.driver.completeImmediately(OAK_MAIN);
  oak = reducer.selectSessionState(harness.getStore(), OAK_MAIN);
  assert.equal(oak.phase.kind, "completed");
  assert.equal(oak.entries[1].toolCalls[0].status, "completed");
  assert.equal(oak.entries[1].toolCalls[0].durationLabel, "180 ms");

  // 3. long_stream + cancel + late chunk rejection
  harness.dispatch({ type: "set_draft", session: OAK_MAIN, draft: "explain" });
  harness.dispatch({ type: "submit_draft", session: OAK_MAIN, timestamp: T0 });
  const streamTurnId = reducer.selectSessionState(harness.getStore(), OAK_MAIN).phase.turnId;
  const streamScript = agent.planSimulatedTurn({
    session: OAK_MAIN,
    turnId: streamTurnId,
    promptText: "explain",
    mode: "long_stream",
    completedTurnCount: 1,
    timestamp: T0,
  });
  assert.ok(
    streamScript.beforePermissionSteps.filter((s) => s.type === "assistant_chunk").length >= 10,
  );
  harness.driver.startTurn(streamScript);
  assert.equal(harness.driver.stepNext(OAK_MAIN), true);
  assert.equal(harness.driver.stepNext(OAK_MAIN), true);
  harness.driver.cancel(OAK_MAIN);
  harness.dispatch({ type: "cancel_turn", session: OAK_MAIN, timestamp: T1 });
  assert.equal(harness.driver.getPendingCount(OAK_MAIN), 0);
  harness.dispatch({
    type: "apply_agent_event",
    event: agent.createLateChunkEvent(OAK_MAIN, streamTurnId),
  });
  oak = reducer.selectSessionState(harness.getStore(), OAK_MAIN);
  assert.equal(oak.phase.kind, "cancelled");
  assert.equal(oak.rejectedEventCount, 1);

  // 4. known_failure and uncertain_delivery
  harness.dispatch({ type: "set_draft", session: OAK_REVIEW, draft: "fail me" });
  harness.dispatch({ type: "submit_draft", session: OAK_REVIEW, timestamp: T0 });
  const failTurnId = reducer.selectSessionState(harness.getStore(), OAK_REVIEW).phase.turnId;
  harness.driver.startTurn(
    agent.planSimulatedTurn({
      session: OAK_REVIEW,
      turnId: failTurnId,
      promptText: "fail me",
      mode: "known_failure",
      completedTurnCount: 4,
      timestamp: T0,
    }),
  );
  assert.equal(
    reducer.selectSessionState(harness.getStore(), OAK_REVIEW).notice.kind,
    "known_failure",
  );

  harness.dispatch({ type: "set_draft", session: OAK_REVIEW, draft: "uncertain" });
  harness.dispatch({ type: "submit_draft", session: OAK_REVIEW, timestamp: T0 });
  const uncTurnId = reducer.selectSessionState(harness.getStore(), OAK_REVIEW).phase.turnId;
  harness.driver.startTurn(
    agent.planSimulatedTurn({
      session: OAK_REVIEW,
      turnId: uncTurnId,
      promptText: "uncertain",
      mode: "uncertain_delivery",
      completedTurnCount: 4,
      timestamp: T0,
    }),
  );
  assert.equal(
    reducer.selectSessionState(harness.getStore(), OAK_REVIEW).notice.kind,
    "uncertain_delivery",
  );
});

test("driver cancel + interrupt_sessions isolates healthy session, edited retry, and non-destructive restore", async (t) => {
  const { server, reducer, agent } = await loadModules();
  t.after(() => server.close());

  const harness = makeDriverHarness(reducer, agent);
  t.after(() => harness.driver.dispose());

  // 1. Interrupt pine stream while oak has a pending permission and queued afterAllow steps
  harness.dispatch({ type: "set_draft", session: PINE_MAIN, draft: "stream disconnect" });
  harness.dispatch({ type: "submit_draft", session: PINE_MAIN, timestamp: T0 });
  const streamTurnId = reducer.selectSessionState(harness.getStore(), PINE_MAIN).phase.turnId;
  harness.driver.startTurn(
    agent.planSimulatedTurn({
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
  const oakTurnId = reducer.selectSessionState(harness.getStore(), OAK_MAIN).phase.turnId;
  harness.driver.startTurn(
    agent.planSimulatedTurn({
      session: OAK_MAIN,
      turnId: oakTurnId,
      promptText: "oak approval",
      mode: "tool_permission",
      completedTurnCount: 0,
      timestamp: T0,
    }),
  );
  harness.driver.completeImmediately(OAK_MAIN);
  const oakPerm = reducer.selectSessionState(harness.getStore(), OAK_MAIN).pendingPermission;
  assert.ok(oakPerm);

  assert.equal(harness.driver.stepNext(PINE_MAIN), true);
  assert.ok(harness.driver.getPendingCount(PINE_MAIN) > 0);
  harness.driver.cancel(PINE_MAIN);
  harness.dispatch({ type: "interrupt_sessions", sessions: [PINE_MAIN], timestamp: T1 });
  assert.equal(harness.driver.getPendingCount(PINE_MAIN), 0);
  harness.dispatch({
    type: "apply_agent_event",
    event: agent.createLateChunkEvent(PINE_MAIN, streamTurnId),
  });
  const pine = reducer.selectSessionState(harness.getStore(), PINE_MAIN);
  assert.equal(pine.phase.kind, "cancelled");
  assert.equal(pine.rejectedEventCount, 1);

  assert.equal(
    reducer.selectSessionState(harness.getStore(), OAK_MAIN).phase.kind,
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
  assert.equal(reducer.selectSessionState(harness.getStore(), OAK_MAIN).phase.kind, "completed");

  // 2. Known failure -> edit draft -> default retry sends edited draft
  harness.dispatch({ type: "set_draft", session: OAK_MAIN, draft: "first attempt" });
  harness.dispatch({ type: "submit_draft", session: OAK_MAIN, timestamp: T0 });
  const failTurnId = reducer.selectSessionState(harness.getStore(), OAK_MAIN).phase.turnId;
  harness.driver.startTurn(
    agent.planSimulatedTurn({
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
  const retryPhase = reducer.selectSessionState(harness.getStore(), OAK_MAIN).phase;
  assert.equal(retryPhase.kind, "sending");
  assert.equal(retryPhase.pendingText, "edited attempt");
  harness.driver.startTurn(
    agent.planSimulatedTurn({
      session: OAK_MAIN,
      turnId: retryPhase.turnId,
      promptText: retryPhase.pendingText,
      mode: "auto",
      completedTurnCount: 1,
      timestamp: T1,
    }),
  );
  harness.driver.completeImmediately(OAK_MAIN);
  assert.equal(
    reducer.selectSessionState(harness.getStore(), OAK_MAIN).entries[2].text,
    "edited attempt",
  );

  // 3. Uncertain delivery -> new draft -> restore preserves both without sending
  harness.dispatch({ type: "set_draft", session: OAK_REVIEW, draft: "maybe sent" });
  harness.dispatch({ type: "submit_draft", session: OAK_REVIEW, timestamp: T0 });
  const uncTurnId = reducer.selectSessionState(harness.getStore(), OAK_REVIEW).phase.turnId;
  harness.driver.startTurn(
    agent.planSimulatedTurn({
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
  const rev = reducer.selectSessionState(harness.getStore(), OAK_REVIEW);
  assert.equal(rev.draft, "newer note\n\nmaybe sent");
  assert.equal(rev.notice.kind, "none");
  assert.equal(harness.driver.getPendingCount(OAK_REVIEW), 0);
});

test("interrupt_sessions seals sending, cancels streaming/permission, and isolates healthy/case-variant sessions", async (t) => {
  const { server, reducer } = await loadModules();
  t.after(() => server.close());
  const d = (s, a) => reducer.reduceChatStore(s, a);
  const UPPER_PINE = { worktreeId: "Pine", sessionId: "main" };
  const idle = reducer.createChatStore();
  assert.equal(d(idle, { type: "interrupt_sessions", sessions: [OAK_MAIN], timestamp: T1 }), idle);

  let s = d(idle, { type: "set_draft", session: OAK_MAIN, draft: "Before loss" });
  s = d(s, { type: "submit_draft", session: OAK_MAIN, timestamp: T0 });
  const sendTurnId = reducer.selectSessionState(s, OAK_MAIN).phase.turnId;
  s = d(s, { type: "set_draft", session: OAK_MAIN, draft: "Keep typed draft" });
  s = d(s, {
    type: "interrupt_sessions",
    sessions: [OAK_MAIN],
    timestamp: T1,
    reason: "Relay lost",
  });
  let st = reducer.selectSessionState(s, OAK_MAIN);
  assert.equal(st.phase.kind, "uncertain_delivery");
  assert.equal(st.draft, "Keep typed draft");
  assert.equal(st.notice.reason, "Relay lost");
  assert.ok(st.sealedTurnIds.includes(sendTurnId));
  s = d(s, {
    type: "apply_agent_event",
    event: { type: "send_accepted", session: OAK_MAIN, turnId: sendTurnId, timestamp: T1 },
  });
  assert.equal(reducer.selectSessionState(s, OAK_MAIN).rejectedEventCount, 1);

  const accept = (store, session, text) => {
    let next = d(store, { type: "set_draft", session, draft: text });
    next = d(next, { type: "submit_draft", session, timestamp: T0 });
    const turnId = reducer.selectSessionState(next, session).phase.turnId;
    next = d(next, {
      type: "apply_agent_event",
      event: { type: "send_accepted", session, turnId, timestamp: T0 },
    });
    return { store: next, turnId };
  };
  const permEvent = (session, turnId, requestId, toolCallId) => ({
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
  st = reducer.selectSessionState(s, PINE_MAIN);
  assert.equal(st.phase.kind, "cancelled");
  assert.equal(st.entries[1].text, "Half");
  assert.equal(
    reducer.selectSessionState(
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
    1,
  );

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
  st = reducer.selectSessionState(s, PINE_MAIN);
  assert.equal(st.phase.kind, "cancelled");
  assert.equal(st.pendingPermission, null);
  assert.equal(st.entries.at(-1).permissionReceipts[0].resolution.status, "cancelled");
  assert.equal(
    reducer.selectSessionState(
      d(s, {
        type: "decide_permission",
        session: PINE_MAIN,
        requestId: "p_pine",
        decision: "allow_once",
        timestamp: T1,
      }),
      PINE_MAIN,
    ).phase.kind,
    "cancelled",
  );
  assert.equal(reducer.selectSessionState(s, OAK_MAIN).phase.kind, "waiting_for_permission");
  assert.equal(reducer.selectSessionState(s, UPPER_PINE).phase.kind, "waiting_for_permission");
  s = d(s, {
    type: "decide_permission",
    session: OAK_MAIN,
    requestId: "p_oak",
    decision: "allow_once",
    timestamp: T1,
  });
  assert.equal(reducer.selectSessionState(s, OAK_MAIN).phase.kind, "streaming");
  s = d(s, {
    type: "decide_permission",
    session: OAK_MAIN,
    requestId: "p_oak",
    decision: "allow_once",
    timestamp: T1,
  });
  assert.equal(reducer.selectSessionState(s, OAK_MAIN).entries.at(-1).permissionReceipts.length, 1);
});
