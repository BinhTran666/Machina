import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { createServer } from "vite";

const DESKTOP_ROOT = path.resolve("apps/desktop");
const OAK_MAIN = { worktreeId: "oak", sessionId: "main" };
const PINE_MAIN = { worktreeId: "pine", sessionId: "main" };
const T0 = "2026-12-27T10:00:00.000Z";
const T1 = "2026-12-27T10:00:05.000Z";

async function loadChatModules() {
  const server = await createServer({
    root: DESKTOP_ROOT,
    logLevel: "error",
    server: { middlewareMode: true },
    appType: "custom",
  });
  try {
    const [identity, reducer] = await Promise.all([
      server.ssrLoadModule("/src/features/chat/session-identity.ts"),
      server.ssrLoadModule("/src/features/chat/conversation-reducer.ts"),
    ]);
    return { server, identity, reducer };
  } catch (error) {
    await server.close();
    throw error;
  }
}

function submitAndAccept(reducer, store, session, text, timestamp = T0) {
  let next = reducer.reduceChatStore(store, { type: "set_draft", session, draft: text });
  next = reducer.reduceChatStore(next, { type: "submit_draft", session, timestamp });
  const turnId = reducer.selectSessionState(next, session).phase.turnId;
  next = reducer.reduceChatStore(next, {
    type: "apply_agent_event",
    event: { type: "send_accepted", session, turnId, timestamp },
  });
  return { store: next, turnId };
}

function makePermissionEvent(
  session,
  turnId,
  requestId = `${turnId}:perm`,
  toolCallId = `${turnId}:cmd`,
) {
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

test("drafts remain isolated across worktrees sharing the same sessionId, case-sensitively and delimiter-safely", async (t) => {
  const { server, identity, reducer } = await loadChatModules();
  t.after(() => server.close());

  const oakReview = { worktreeId: "oak", sessionId: "review" };
  const OakMain = { worktreeId: "Oak", sessionId: "main" };
  const slashLeft = { worktreeId: "a/b", sessionId: "c" };
  const slashRight = { worktreeId: "a", sessionId: "b/c" };

  assert.notEqual(identity.toSessionKey(OAK_MAIN), identity.toSessionKey(PINE_MAIN));
  assert.notEqual(identity.toSessionKey(OAK_MAIN), identity.toSessionKey(oakReview));
  assert.notEqual(identity.toSessionKey(OAK_MAIN), identity.toSessionKey(OakMain));
  assert.notEqual(identity.toSessionKey(slashLeft), identity.toSessionKey(slashRight));

  let store = reducer.createChatStore();
  for (const [session, draft] of [
    [OAK_MAIN, "Draft in oak/main"],
    [PINE_MAIN, "Draft in pine/main"],
    [oakReview, "Draft in oak/review"],
    [OakMain, "Draft in Oak/main"],
    [slashLeft, "Draft in a/b + c"],
    [slashRight, "Draft in a + b/c"],
  ]) {
    store = reducer.reduceChatStore(store, { type: "set_draft", session, draft });
  }

  assert.equal(reducer.selectSessionState(store, OAK_MAIN).draft, "Draft in oak/main");
  assert.equal(reducer.selectSessionState(store, PINE_MAIN).draft, "Draft in pine/main");
  assert.equal(reducer.selectSessionState(store, oakReview).draft, "Draft in oak/review");
  assert.equal(reducer.selectSessionState(store, OakMain).draft, "Draft in Oak/main");
  assert.equal(reducer.selectSessionState(store, slashLeft).draft, "Draft in a/b + c");
  assert.equal(reducer.selectSessionState(store, slashRight).draft, "Draft in a + b/c");
});

test("blank submit is rejected and rapid duplicate submission is prevented while active", async (t) => {
  const { server, reducer } = await loadChatModules();
  t.after(() => server.close());

  let store = reducer.createChatStore();
  for (const blank of ["", "   ", "\n\t  "]) {
    store = reducer.reduceChatStore(store, { type: "set_draft", session: OAK_MAIN, draft: blank });
    store = reducer.reduceChatStore(store, {
      type: "submit_draft",
      session: OAK_MAIN,
      timestamp: T0,
    });
    const state = reducer.selectSessionState(store, OAK_MAIN);
    assert.equal(state.phase.kind, "idle");
    assert.equal(store.nextSequence, 1);
  }

  store = reducer.reduceChatStore(store, { type: "set_draft", session: OAK_MAIN, draft: "Hello" });
  store = reducer.reduceChatStore(store, {
    type: "submit_draft",
    session: OAK_MAIN,
    timestamp: T0,
  });
  assert.equal(store.nextSequence, 2);
  assert.deepEqual(reducer.selectSessionState(store, OAK_MAIN).phase, {
    kind: "sending",
    turnId: "turn_1",
    pendingText: "Hello",
  });
  assert.equal(reducer.isTurnActive(reducer.selectSessionState(store, OAK_MAIN).phase), true);

  store = reducer.reduceChatStore(store, {
    type: "set_draft",
    session: OAK_MAIN,
    draft: "Duplicate",
  });
  store = reducer.reduceChatStore(store, {
    type: "submit_draft",
    session: OAK_MAIN,
    timestamp: T1,
  });
  assert.equal(store.nextSequence, 2);
  assert.equal(reducer.selectSessionState(store, OAK_MAIN).draft, "Duplicate");
  assert.equal(reducer.selectSessionState(store, OAK_MAIN).phase.turnId, "turn_1");

  store = reducer.reduceChatStore(store, {
    type: "apply_agent_event",
    event: { type: "send_accepted", session: OAK_MAIN, turnId: "turn_1", timestamp: T0 },
  });
  store = reducer.reduceChatStore(store, {
    type: "submit_draft",
    session: OAK_MAIN,
    timestamp: T1,
  });
  assert.equal(store.nextSequence, 2);
  assert.equal(reducer.selectSessionState(store, OAK_MAIN).phase.kind, "streaming");
});

test("streaming turn lifecycle tracks chunks, tools, completion, and session reset", async (t) => {
  const { server, reducer } = await loadChatModules();
  t.after(() => server.close());

  let { store, turnId } = submitAndAccept(
    reducer,
    reducer.createChatStore(),
    OAK_MAIN,
    "Run audit",
  );
  store = reducer.reduceChatStore(store, {
    type: "apply_agent_event",
    event: { type: "assistant_chunk", session: OAK_MAIN, turnId, delta: "Starting " },
  });
  store = reducer.reduceChatStore(store, {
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
  store = reducer.reduceChatStore(store, {
    type: "apply_agent_event",
    event: {
      type: "tool_output",
      session: OAK_MAIN,
      turnId,
      toolCallId: "tool_1",
      outputDelta: "line 1\n",
    },
  });
  store = reducer.reduceChatStore(store, {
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
  store = reducer.reduceChatStore(store, {
    type: "apply_agent_event",
    event: { type: "assistant_chunk", session: OAK_MAIN, turnId, delta: "finish." },
  });
  store = reducer.reduceChatStore(store, {
    type: "apply_agent_event",
    event: { type: "turn_completed", session: OAK_MAIN, turnId, stopReason: "end_turn" },
  });

  const state = reducer.selectSessionState(store, OAK_MAIN);
  assert.equal(state.phase.kind, "completed");
  assert.equal(state.entries.length, 2);
  assert.equal(state.entries[0].id, `${turnId}:user`);
  assert.equal(state.entries[1].id, `${turnId}:assistant`);
  assert.equal(state.entries[1].text, "Starting finish.");
  assert.equal(state.entries[1].simulated, true);
  assert.equal(state.entries[1].toolCalls[0].status, "completed");
  assert.equal(state.entries[1].toolCalls[0].output, "line 1\ndone");
  assert.equal(state.entries[1].toolCalls[0].durationLabel, "22 ms");
  assert.ok(state.sealedTurnIds.includes(turnId));

  store = reducer.reduceChatStore(store, {
    type: "set_draft",
    session: PINE_MAIN,
    draft: "keep me",
  });
  store = reducer.reduceChatStore(store, { type: "reset_session", session: OAK_MAIN });
  assert.equal(reducer.selectSessionState(store, OAK_MAIN).entries.length, 0);
  assert.equal(reducer.selectSessionState(store, OAK_MAIN).phase.kind, "idle");
  assert.equal(reducer.selectSessionState(store, PINE_MAIN).draft, "keep me");
});

test("cancel_turn restores sending draft, cancels in-flight tools and permissions, and rejects late events", async (t) => {
  const { server, reducer } = await loadChatModules();
  t.after(() => server.close());

  let store = reducer.createChatStore();
  store = reducer.reduceChatStore(store, {
    type: "set_draft",
    session: OAK_MAIN,
    draft: "Pending text",
  });
  store = reducer.reduceChatStore(store, {
    type: "submit_draft",
    session: OAK_MAIN,
    timestamp: T0,
  });
  const sendTurn = reducer.selectSessionState(store, OAK_MAIN).phase.turnId;
  store = reducer.reduceChatStore(store, { type: "cancel_turn", session: OAK_MAIN, timestamp: T1 });
  let state = reducer.selectSessionState(store, OAK_MAIN);
  assert.equal(state.phase.kind, "cancelled");
  assert.equal(state.draft, "Pending text");
  assert.equal(state.entries.length, 0);
  assert.ok(state.sealedTurnIds.includes(sendTurn));

  const stream = submitAndAccept(reducer, store, PINE_MAIN, "Stream then stop");
  store = reducer.reduceChatStore(stream.store, {
    type: "apply_agent_event",
    event: {
      type: "assistant_chunk",
      session: PINE_MAIN,
      turnId: stream.turnId,
      delta: "Partial output",
    },
  });
  store = reducer.reduceChatStore(store, {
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
  store = reducer.reduceChatStore(store, {
    type: "apply_agent_event",
    event: makePermissionEvent(PINE_MAIN, stream.turnId, "p_cancel", "t_wait"),
  });
  store = reducer.reduceChatStore(store, {
    type: "cancel_turn",
    session: PINE_MAIN,
    timestamp: T1,
  });

  state = reducer.selectSessionState(store, PINE_MAIN);
  assert.equal(state.phase.kind, "cancelled");
  assert.equal(state.pendingPermission, null);
  assert.equal(state.entries[1].text, "Partial output");
  assert.equal(state.entries[1].status, "cancelled");
  assert.equal(state.entries[1].stopReason, "cancelled");
  assert.equal(state.entries[1].toolCalls[0].status, "completed");
  assert.equal(state.entries[1].toolCalls[1].status, "cancelled");
  assert.equal(state.entries[1].permissionReceipts.length, 1);
  assert.equal(state.entries[1].permissionReceipts[0].resolution.status, "cancelled");

  for (const event of [
    { type: "assistant_chunk", session: PINE_MAIN, turnId: stream.turnId, delta: "LATE" },
    {
      type: "tool_finished",
      session: PINE_MAIN,
      turnId: stream.turnId,
      toolCallId: "t_wait",
      status: "completed",
    },
    { type: "turn_completed", session: PINE_MAIN, turnId: stream.turnId, stopReason: "end_turn" },
  ]) {
    store = reducer.reduceChatStore(store, { type: "apply_agent_event", event });
  }
  store = reducer.reduceChatStore(store, {
    type: "decide_permission",
    session: PINE_MAIN,
    requestId: "p_cancel",
    decision: "allow_once",
    timestamp: T1,
  });

  state = reducer.selectSessionState(store, PINE_MAIN);
  assert.equal(state.rejectedEventCount, 4);
  assert.ok(state.lastRejectedReason);
  assert.equal(state.entries[1].text, "Partial output");
  assert.equal(state.entries[1].permissionReceipts[0].resolution.status, "cancelled");
});

test("cross-session events and permission decisions are rejected without mutating the target session", async (t) => {
  const { server, reducer } = await loadChatModules();
  t.after(() => server.close());

  const started = submitAndAccept(reducer, reducer.createChatStore(), OAK_MAIN, "Stay in oak");
  let store = reducer.reduceChatStore(started.store, {
    type: "apply_agent_event",
    event: makePermissionEvent(OAK_MAIN, started.turnId, "req_oak"),
  });

  store = reducer.reduceChatStore(store, {
    type: "apply_agent_event",
    event: {
      type: "assistant_chunk",
      session: PINE_MAIN,
      turnId: started.turnId,
      delta: "wrong session",
    },
  });
  store = reducer.reduceChatStore(store, {
    type: "decide_permission",
    session: PINE_MAIN,
    requestId: "req_oak",
    decision: "allow_once",
    timestamp: T1,
  });

  const oakState = reducer.selectSessionState(store, OAK_MAIN);
  const pineState = reducer.selectSessionState(store, PINE_MAIN);
  assert.equal(oakState.rejectedEventCount, 0);
  assert.equal(oakState.pendingPermission.requestId, "req_oak");
  assert.equal(oakState.phase.kind, "waiting_for_permission");
  assert.equal(pineState.rejectedEventCount, 2);
  assert.equal(pineState.entries.length, 0);
});

test("known pre-send failure preserves draft without fake sent message, and double retry submits once", async (t) => {
  const { server, reducer } = await loadChatModules();
  t.after(() => server.close());

  let store = reducer.createChatStore();
  store = reducer.reduceChatStore(store, {
    type: "set_draft",
    session: OAK_MAIN,
    draft: "Send safely",
  });
  store = reducer.reduceChatStore(store, {
    type: "submit_draft",
    session: OAK_MAIN,
    timestamp: T0,
  });
  const failedTurnId = reducer.selectSessionState(store, OAK_MAIN).phase.turnId;
  store = reducer.reduceChatStore(store, {
    type: "apply_agent_event",
    event: {
      type: "send_failed_known",
      session: OAK_MAIN,
      turnId: failedTurnId,
      reason: "Offline",
    },
  });

  let state = reducer.selectSessionState(store, OAK_MAIN);
  assert.equal(state.entries.length, 0);
  assert.equal(state.draft, "Send safely");
  assert.equal(state.phase.kind, "failed");
  assert.deepEqual(state.notice, {
    kind: "known_failure",
    failedTurnId,
    messageText: "Send safely",
    reason: "Offline",
    retryCount: 0,
  });

  store = reducer.reduceChatStore(store, {
    type: "retry_known_failure",
    session: OAK_MAIN,
    timestamp: T1,
  });
  const retryTurnId = reducer.selectSessionState(store, OAK_MAIN).phase.turnId;
  const seqAfterFirstRetry = store.nextSequence;
  assert.notEqual(retryTurnId, failedTurnId);
  assert.equal(reducer.selectSessionState(store, OAK_MAIN).draft, "");
  assert.equal(reducer.selectSessionState(store, OAK_MAIN).notice.kind, "none");

  store = reducer.reduceChatStore(store, {
    type: "retry_known_failure",
    session: OAK_MAIN,
    timestamp: T1,
  });
  state = reducer.selectSessionState(store, OAK_MAIN);
  assert.equal(store.nextSequence, seqAfterFirstRetry);
  assert.equal(state.phase.turnId, retryTurnId);

  // Blank draft rejected for default current_draft retry
  store = reducer.reduceChatStore(store, {
    type: "apply_agent_event",
    event: {
      type: "send_failed_known",
      session: OAK_MAIN,
      turnId: retryTurnId,
      reason: "Still offline",
    },
  });
  store = reducer.reduceChatStore(store, { type: "set_draft", session: OAK_MAIN, draft: "   " });
  const seqBeforeBlank = store.nextSequence;
  store = reducer.reduceChatStore(store, {
    type: "retry_known_failure",
    session: OAK_MAIN,
    timestamp: T1,
  });
  assert.equal(store.nextSequence, seqBeforeBlank);
  assert.equal(reducer.selectSessionState(store, OAK_MAIN).phase.kind, "failed");

  // Default retry sends the edited draft and clears it
  store = reducer.reduceChatStore(store, {
    type: "set_draft",
    session: OAK_MAIN,
    draft: "Edited draft",
  });
  store = reducer.reduceChatStore(store, {
    type: "retry_known_failure",
    session: OAK_MAIN,
    timestamp: T1,
  });
  const editedRetryTurnId = reducer.selectSessionState(store, OAK_MAIN).phase.turnId;
  assert.equal(reducer.selectSessionState(store, OAK_MAIN).draft, "");
  assert.equal(reducer.selectSessionState(store, OAK_MAIN).phase.pendingText, "Edited draft");

  // Explicit source: "original" sends failed messageText while preserving newer draft
  store = reducer.reduceChatStore(store, {
    type: "apply_agent_event",
    event: {
      type: "send_failed_known",
      session: OAK_MAIN,
      turnId: editedRetryTurnId,
      reason: "Still offline",
    },
  });
  store = reducer.reduceChatStore(store, {
    type: "set_draft",
    session: OAK_MAIN,
    draft: "Newer draft",
  });
  store = reducer.reduceChatStore(store, {
    type: "retry_known_failure",
    session: OAK_MAIN,
    source: "original",
    timestamp: T1,
  });
  assert.equal(reducer.selectSessionState(store, OAK_MAIN).draft, "Newer draft");
  assert.equal(reducer.selectSessionState(store, OAK_MAIN).phase.pendingText, "Edited draft");
});

test("uncertain delivery seals turn, never auto-resends, and restore_uncertain_draft restores without sending", async (t) => {
  const { server, reducer } = await loadChatModules();
  t.after(() => server.close());

  let store = reducer.createChatStore();
  store = reducer.reduceChatStore(store, {
    type: "set_draft",
    session: OAK_MAIN,
    draft: "Check delivery",
  });
  store = reducer.reduceChatStore(store, {
    type: "submit_draft",
    session: OAK_MAIN,
    timestamp: T0,
  });
  const uncertainTurnId = reducer.selectSessionState(store, OAK_MAIN).phase.turnId;
  store = reducer.reduceChatStore(store, {
    type: "apply_agent_event",
    event: {
      type: "send_outcome_uncertain",
      session: OAK_MAIN,
      turnId: uncertainTurnId,
      reason: "Dropped",
    },
  });

  let state = reducer.selectSessionState(store, OAK_MAIN);
  assert.equal(state.entries.length, 0);
  assert.equal(state.draft, "");
  assert.equal(state.phase.kind, "uncertain_delivery");
  assert.ok(state.sealedTurnIds.includes(uncertainTurnId));
  assert.equal(state.notice.kind, "uncertain_delivery");

  store = reducer.reduceChatStore(store, {
    type: "apply_agent_event",
    event: { type: "send_accepted", session: OAK_MAIN, turnId: uncertainTurnId, timestamp: T1 },
  });
  assert.equal(reducer.selectSessionState(store, OAK_MAIN).rejectedEventCount, 1);

  const seqBeforeRestore = store.nextSequence;
  store = reducer.reduceChatStore(store, { type: "restore_uncertain_draft", session: OAK_MAIN });
  state = reducer.selectSessionState(store, OAK_MAIN);
  assert.equal(state.draft, "Check delivery");
  assert.equal(state.notice.kind, "none");
  assert.equal(state.phase.kind, "uncertain_delivery");
  assert.equal(store.nextSequence, seqBeforeRestore);
});

test("repro: restore_uncertain_draft preserves newer draft without overwriting or resending", async (t) => {
  const { server, reducer } = await loadChatModules();
  t.after(() => server.close());

  let store = reducer.createChatStore();
  store = reducer.reduceChatStore(store, {
    type: "set_draft",
    session: OAK_MAIN,
    draft: "Original uncertain text",
  });
  store = reducer.reduceChatStore(store, {
    type: "submit_draft",
    session: OAK_MAIN,
    timestamp: T0,
  });
  const uncertainTurnId = reducer.selectSessionState(store, OAK_MAIN).phase.turnId;
  store = reducer.reduceChatStore(store, {
    type: "apply_agent_event",
    event: {
      type: "send_outcome_uncertain",
      session: OAK_MAIN,
      turnId: uncertainTurnId,
      reason: "Connection dropped",
    },
  });
  store = reducer.reduceChatStore(store, {
    type: "set_draft",
    session: OAK_MAIN,
    draft: "Newer unsent draft",
  });

  const seqBeforeRestore = store.nextSequence;
  store = reducer.reduceChatStore(store, { type: "restore_uncertain_draft", session: OAK_MAIN });
  const state = reducer.selectSessionState(store, OAK_MAIN);
  assert.ok(state.draft.includes("Newer unsent draft"), "newer draft must survive Restore");
  assert.ok(
    state.draft.includes("Original uncertain text"),
    "uncertain text must also be recoverable without overwriting newer draft",
  );
  assert.equal(state.notice.kind, "none");
  assert.equal(state.entries.length, 0);
  assert.equal(store.nextSequence, seqBeforeRestore);
});

test("repro: retry_known_failure sends edited draft by default and supports explicit original retry", async (t) => {
  const { server, reducer } = await loadChatModules();
  t.after(() => server.close());

  let store = reducer.createChatStore();
  store = reducer.reduceChatStore(store, {
    type: "set_draft",
    session: OAK_MAIN,
    draft: "Original failed text",
  });
  store = reducer.reduceChatStore(store, {
    type: "submit_draft",
    session: OAK_MAIN,
    timestamp: T0,
  });
  const failedTurnId = reducer.selectSessionState(store, OAK_MAIN).phase.turnId;
  store = reducer.reduceChatStore(store, {
    type: "apply_agent_event",
    event: {
      type: "send_failed_known",
      session: OAK_MAIN,
      turnId: failedTurnId,
      reason: "Offline",
    },
  });
  store = reducer.reduceChatStore(store, {
    type: "set_draft",
    session: OAK_MAIN,
    draft: "Edited replacement text",
  });
  store = reducer.reduceChatStore(store, {
    type: "retry_known_failure",
    session: OAK_MAIN,
    timestamp: T1,
  });
  let state = reducer.selectSessionState(store, OAK_MAIN);
  assert.equal(state.phase.kind, "sending");
  assert.equal(state.phase.pendingText, "Edited replacement text");
  assert.equal(state.draft, "");

  // Explicit source: "original" sends original text while preserving newer edited draft
  const editedTurnId = state.phase.turnId;
  store = reducer.reduceChatStore(store, {
    type: "apply_agent_event",
    event: {
      type: "send_failed_known",
      session: OAK_MAIN,
      turnId: editedTurnId,
      reason: "Offline again",
    },
  });
  store = reducer.reduceChatStore(store, {
    type: "set_draft",
    session: OAK_MAIN,
    draft: "Keep this edit",
  });
  store = reducer.reduceChatStore(store, {
    type: "retry_known_failure",
    session: OAK_MAIN,
    source: "original",
    timestamp: T1,
  });
  state = reducer.selectSessionState(store, OAK_MAIN);
  assert.equal(state.phase.kind, "sending");
  assert.equal(state.phase.pendingText, "Edited replacement text");
  assert.equal(state.draft, "Keep this edit");
});

test("permission allow_once grants once, while stale clicks, deny, and dismiss enforce invariants", async (t) => {
  const { server, reducer } = await loadChatModules();
  t.after(() => server.close());

  const allowRun = submitAndAccept(reducer, reducer.createChatStore(), OAK_MAIN, "Allow test");
  let store = reducer.reduceChatStore(allowRun.store, {
    type: "apply_agent_event",
    event: makePermissionEvent(OAK_MAIN, allowRun.turnId, "req_1", "cmd_1"),
  });
  store = reducer.reduceChatStore(store, {
    type: "decide_permission",
    session: OAK_MAIN,
    requestId: "wrong_req",
    decision: "allow_once",
    timestamp: T1,
  });
  assert.equal(reducer.selectSessionState(store, OAK_MAIN).rejectedEventCount, 1);
  assert.equal(reducer.selectSessionState(store, OAK_MAIN).phase.kind, "waiting_for_permission");

  store = reducer.reduceChatStore(store, {
    type: "decide_permission",
    session: OAK_MAIN,
    requestId: "req_1",
    decision: "allow_once",
    timestamp: T1,
  });
  let state = reducer.selectSessionState(store, OAK_MAIN);
  assert.equal(state.phase.kind, "streaming");
  assert.equal(state.pendingPermission, null);
  assert.equal(state.entries[1].toolCalls[0].status, "running");
  assert.equal(state.entries[1].permissionReceipts[0].resolution.status, "allowed");

  store = reducer.reduceChatStore(store, {
    type: "decide_permission",
    session: OAK_MAIN,
    requestId: "req_1",
    decision: "allow_once",
    timestamp: T1,
  });
  assert.equal(reducer.selectSessionState(store, OAK_MAIN).rejectedEventCount, 2);
  assert.equal(reducer.selectSessionState(store, OAK_MAIN).entries[1].permissionReceipts.length, 1);

  for (const [decision, expectedStatus, expectedStop] of [
    ["deny", "denied", "permission_denied"],
    ["dismiss", "dismissed", "permission_dismissed"],
  ]) {
    const run = submitAndAccept(reducer, reducer.createChatStore(), PINE_MAIN, `Test ${decision}`);
    let s = reducer.reduceChatStore(run.store, {
      type: "apply_agent_event",
      event: makePermissionEvent(PINE_MAIN, run.turnId, `req_${decision}`, `cmd_${decision}`),
    });
    s = reducer.reduceChatStore(s, {
      type: "decide_permission",
      session: PINE_MAIN,
      requestId: `req_${decision}`,
      decision,
      timestamp: T1,
    });
    s = reducer.reduceChatStore(s, {
      type: "apply_agent_event",
      event: { type: "assistant_chunk", session: PINE_MAIN, turnId: run.turnId, delta: "LATE" },
    });
    const st = reducer.selectSessionState(s, PINE_MAIN);
    assert.equal(st.phase.kind, "completed");
    assert.equal(st.pendingPermission, null);
    assert.ok(st.sealedTurnIds.includes(run.turnId));
    assert.equal(st.entries[1].stopReason, expectedStop);
    assert.equal(st.entries[1].toolCalls[0].status, expectedStatus);
    assert.equal(st.entries[1].permissionReceipts[0].resolution.status, expectedStatus);
    assert.match(st.entries[1].text, new RegExp(`Simulated permission ${expectedStatus}`));
    assert.equal(st.rejectedEventCount, 1);
  }
});
