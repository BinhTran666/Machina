import type { AgentEvent, ScenarioSendMode } from "./conversation-types";
import type { ChatSessionRef } from "./session-identity";

export type SimulatedTurnScript = {
  readonly turnId: string;
  readonly session: ChatSessionRef;
  readonly preSendOutcome: "accept" | "known_failure" | "uncertain_delivery";
  readonly failureReason?: string | undefined;
  readonly beforePermissionSteps: readonly AgentEvent[];
  readonly permissionStep?: AgentEvent | undefined;
  readonly afterAllowSteps: readonly AgentEvent[];
};

const PERMISSION_TRIGGER = /\b(den(?:y|ied)|permission|test|run|edit|command)/i;
export const KNOWN_FAILURE_REASON =
  "Simulated transport unavailable before send reached the agent.";
export const UNCERTAIN_DELIVERY_REASON =
  "Simulated connection dropped after submit. Delivery status is unknown — message was not resent automatically.";

function resolveMode(
  mode: ScenarioSendMode,
  promptText: string,
  completedTurnCount: number,
): Exclude<ScenarioSendMode, "auto"> {
  if (mode !== "auto") return mode;
  return PERMISSION_TRIGGER.test(promptText) || completedTurnCount % 2 === 1
    ? "tool_permission"
    : "long_stream";
}

function buildToolPermissionScript(
  session: ChatSessionRef,
  turnId: string,
  promptText: string,
): SimulatedTurnScript {
  const toolCallId = `${turnId}:cmd`;
  const requestId = `${turnId}:perm`;
  const preview = promptText.length > 64 ? `${promptText.slice(0, 61)}...` : promptText;
  const target = "crates/machina-acp-runtime/src/session.rs";
  return {
    turnId,
    session,
    preSendOutcome: "accept",
    beforePermissionSteps: [
      {
        type: "assistant_chunk",
        session,
        turnId,
        delta: `Checking request ("${preview}") before running the targeted ACP session tests.\n\n`,
      },
    ],
    permissionStep: {
      type: "permission_requested",
      session,
      turnId,
      request: {
        requestId,
        toolCallId,
        action: "Run targeted ACP session tests",
        target,
        rationale: "Simulated command requires explicit approval before running.",
        commandPreview: "cargo test -p machina-acp-runtime -- session::tests",
      },
      toolCall: {
        id: toolCallId,
        name: "run_command",
        kind: "command",
        target,
        summary: "Run cargo test for ACP session module",
        output: "",
      },
    },
    afterAllowSteps: [
      {
        type: "tool_output",
        session,
        turnId,
        toolCallId,
        outputDelta: "$ cargo test -p machina-acp-runtime -- session::tests\nrunning 4 tests\n",
      },
      {
        type: "tool_output",
        session,
        turnId,
        toolCallId,
        outputDelta:
          "test session::tests::preserves_identity ... ok\ntest session::tests::seals_cancelled_turn ... ok\n",
      },
      {
        type: "tool_finished",
        session,
        turnId,
        toolCallId,
        status: "completed",
        outputAppend: "test result: ok. 4 passed; 0 failed; 0 ignored\n",
        durationLabel: "180 ms",
      },
      {
        type: "assistant_chunk",
        session,
        turnId,
        delta:
          "### Simulated test summary\n\n- Permission granted **once** for this command.\n- All 4 targeted checks passed.\n\n",
      },
      {
        type: "assistant_chunk",
        session,
        turnId,
        delta:
          '```rust\nfn verify_session_seal(sealed: &[&str], turn_id: &str) -> bool {\n    let reason = "turn already sealed after cancellation or permission decision in simulated ACP runtime";\n    !sealed.contains(&turn_id) && !reason.is_empty()\n}\n```',
      },
      { type: "turn_completed", session, turnId, stopReason: "end_turn" },
    ],
  };
}

function buildLongStreamScript(session: ChatSessionRef, turnId: string): SimulatedTurnScript {
  const chunks = [
    "## Simulated streaming walkthrough\n\n",
    "This deterministic reply streams across multiple steps ",
    "so you can test **Stop**, scroll-follow, and late-chunk rejection.\n\n",
    "### Key checks\n",
    "- Blank submits and IME Enter keys never trigger a send.\n",
    "- Worktree drafts stay isolated via `toSessionKey`.\n",
    "- In-flight tools transition to `cancelled` when stopped.\n\n",
    "### Sample guard\n",
    "```ts\n",
    "export function inspectStreamLine(sessionKey: string, turnId: string): string {\n",
    '  const note = "Long simulated code line included so horizontal scrolling stays inside the fenced block even inside narrow split panes";\n',
    "  return `${sessionKey}:${turnId}:${note}`;\n}\n```\n\n",
    "Stream complete. No external commands were executed.",
  ];
  return {
    turnId,
    session,
    preSendOutcome: "accept",
    beforePermissionSteps: [
      {
        type: "tool_started",
        session,
        turnId,
        toolCall: {
          id: `${turnId}:read`,
          name: "read_file",
          kind: "read",
          target: "apps/desktop/src/features/chat/conversation-reducer.ts",
          summary: "Loaded reducer state transitions",
          status: "completed",
          durationLabel: "14 ms",
          output: "Verified active-turn and sealed-turn guards.",
        },
      },
      ...chunks.map((delta): AgentEvent => ({ type: "assistant_chunk", session, turnId, delta })),
      { type: "turn_completed", session, turnId, stopReason: "end_turn" },
    ],
    afterAllowSteps: [],
  };
}

export function planSimulatedTurn(params: {
  readonly session: ChatSessionRef;
  readonly turnId: string;
  readonly promptText: string;
  readonly mode: ScenarioSendMode;
  readonly completedTurnCount: number;
  readonly timestamp: string;
}): SimulatedTurnScript {
  const session: ChatSessionRef = {
    worktreeId: params.session.worktreeId,
    sessionId: params.session.sessionId,
  };
  const resolved = resolveMode(params.mode, params.promptText, params.completedTurnCount);
  if (resolved === "known_failure") {
    return {
      turnId: params.turnId,
      session,
      preSendOutcome: "known_failure",
      failureReason: KNOWN_FAILURE_REASON,
      beforePermissionSteps: [],
      afterAllowSteps: [],
    };
  }
  if (resolved === "uncertain_delivery") {
    return {
      turnId: params.turnId,
      session,
      preSendOutcome: "uncertain_delivery",
      failureReason: UNCERTAIN_DELIVERY_REASON,
      beforePermissionSteps: [],
      afterAllowSteps: [],
    };
  }
  return resolved === "tool_permission"
    ? buildToolPermissionScript(session, params.turnId, params.promptText)
    : buildLongStreamScript(session, params.turnId);
}

export function createLateChunkEvent(
  session: ChatSessionRef,
  turnId: string,
  text = "\n[LATE SIMULATED CHUNK — must be rejected]",
): AgentEvent {
  return {
    type: "assistant_chunk",
    session: { worktreeId: session.worktreeId, sessionId: session.sessionId },
    turnId,
    delta: text,
  };
}
