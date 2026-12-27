import { useState } from "react";
import { defineFixture } from "../../component-fixtures/define-fixture";
import { Button } from "../../design-system/primitives";
import { ChatDemo } from "./ChatDemo";
import { ChatPane } from "./ChatPane";
import { createEmptySessionState } from "./conversation-reducer";
import type { ChatDensity, ConversationSessionState } from "./conversation-types";
import { createSeededSession, DEMO_SESSIONS } from "./demo-seed";
import { type ChatSessionRef, formatSessionBadge, toSessionKey } from "./session-identity";

const noop = () => {};

function SessionSwitcher({
  selected,
  onSelect,
}: {
  readonly selected: ChatSessionRef;
  readonly onSelect: (session: ChatSessionRef) => void;
}) {
  const selectedKey = toSessionKey(selected);
  return (
    <div
      role="group"
      aria-label="Stand-in session selector"
      className="flex flex-wrap items-center gap-1.5"
    >
      {DEMO_SESSIONS.map((ref) => {
        const key = toSessionKey(ref);
        const active = key === selectedKey;
        return (
          <Button
            key={key}
            variant={active ? "secondary" : "ghost"}
            size="xs"
            aria-pressed={active}
            data-fixture-session={formatSessionBadge(ref)}
            onClick={() => onSelect(ref)}
          >
            {formatSessionBadge(ref)}
          </Button>
        );
      })}
    </div>
  );
}

function InteractiveHarness() {
  const [selected, setSelected] = useState<ChatSessionRef>(
    DEMO_SESSIONS[0] ?? { worktreeId: "oak", sessionId: "main" },
  );
  const [density, setDensity] = useState<ChatDensity>("comfortable");

  return (
    <div className="flex h-[720px] flex-col overflow-hidden rounded-lg border border-line bg-canvas">
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-line-subtle bg-elevated px-3 py-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs font-semibold text-fg-muted">Sessions (fixture only)</span>
          <SessionSwitcher selected={selected} onSelect={setSelected} />
        </div>
        <div role="group" aria-label="Density" className="flex items-center gap-1">
          <Button
            variant={density === "comfortable" ? "secondary" : "ghost"}
            size="xs"
            aria-pressed={density === "comfortable"}
            onClick={() => setDensity("comfortable")}
          >
            Comfortable
          </Button>
          <Button
            variant={density === "compact" ? "secondary" : "ghost"}
            size="xs"
            aria-pressed={density === "compact"}
            onClick={() => setDensity("compact")}
          >
            Compact
          </Button>
        </div>
      </div>
      <div className="min-h-0 flex-1">
        <ChatDemo
          worktreeId={selected.worktreeId}
          sessionId={selected.sessionId}
          density={density}
          showScenarioControls
        />
      </div>
    </div>
  );
}

function TwoPropsHarness() {
  const [selected, setSelected] = useState<ChatSessionRef>(
    DEMO_SESSIONS[0] ?? { worktreeId: "oak", sessionId: "main" },
  );

  return (
    <div className="flex h-[640px] flex-col overflow-hidden rounded-lg border border-line bg-canvas">
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line-subtle bg-elevated px-3 py-2">
        <span className="text-xs font-semibold text-fg-muted">Parent props</span>
        <SessionSwitcher selected={selected} onSelect={setSelected} />
      </div>
      <div className="min-h-0 flex-1">
        <ChatDemo worktreeId={selected.worktreeId} sessionId={selected.sessionId} />
      </div>
    </div>
  );
}

const OAK_REVIEW: ChatSessionRef = { worktreeId: "oak", sessionId: "review" };
const PINE_MAIN: ChatSessionRef = { worktreeId: "pine", sessionId: "main" };

function buildSurroundingsState(): ConversationSessionState {
  const target = "crates/machina-acp-runtime/src/session.rs";
  return {
    ...createEmptySessionState(PINE_MAIN),
    draft: "Draft line 1: verify session sealing\nDraft line 2: keep Send/Stop unobscured at 320px",
    phase: { kind: "waiting_for_permission", turnId: "t_perm", requestId: "req_perm_1" },
    entries: [
      {
        kind: "user_message",
        id: "t_perm:user",
        turnId: "t_perm",
        text: "Run the ACP runtime session tests and check cancellation behavior.",
        timestamp: "2026-12-27T10:00:00.000Z",
      },
      {
        kind: "assistant_turn",
        id: "t_perm:assistant",
        turnId: "t_perm",
        timestamp: "2026-12-27T10:00:01.000Z",
        status: "waiting_for_permission",
        simulated: true,
        permissionReceipts: [],
        text: "Reviewed `session.rs` first. Waiting for your approval to run the simulated test command.",
        toolCalls: [
          {
            id: "t_perm:read",
            turnId: "t_perm",
            name: "read_file",
            kind: "read",
            target,
            summary: "Read cancellation guard",
            status: "completed",
            durationLabel: "16 ms",
            output: "fn seal_turn(turn_id: &str) { /* simulated output */ }",
            simulated: true,
          },
          {
            id: "t_perm:cmd",
            turnId: "t_perm",
            name: "run_command",
            kind: "command",
            target,
            summary: "Run targeted ACP session tests",
            status: "awaiting_permission",
            output: "",
            simulated: true,
          },
        ],
      },
    ],
    pendingPermission: {
      requestId: "req_perm_1",
      turnId: "t_perm",
      toolCallId: "t_perm:cmd",
      session: PINE_MAIN,
      action: "Run targeted ACP session tests",
      target,
      rationale: "Simulated command requires explicit approval before continuing.",
      commandPreview: "cargo test -p machina-acp-runtime -- session::tests",
      simulated: true,
      resolution: { status: "pending" },
    },
  };
}

function buildStreamingState(): ConversationSessionState {
  const seeded = createSeededSession(OAK_REVIEW);
  return {
    ...seeded,
    phase: { kind: "streaming", turnId: "t_stream" },
    entries: [
      ...seeded.entries,
      {
        kind: "user_message",
        id: "t_stream:user",
        turnId: "t_stream",
        text: "Summarize remaining edge cases while streaming.",
        timestamp: "2026-12-27T10:05:00.000Z",
      },
      {
        kind: "assistant_turn",
        id: "t_stream:assistant",
        turnId: "t_stream",
        timestamp: "2026-12-27T10:05:01.000Z",
        status: "streaming",
        simulated: true,
        toolCalls: [],
        permissionReceipts: [],
        text: "Streaming edge-case review in progress...\n\n- Late chunks after cancellation remain sealed.\n- Scroll position stays preserved while reading earlier turns.",
      },
    ],
  };
}

function buildKnownFailureState(): ConversationSessionState {
  return {
    ...createSeededSession(PINE_MAIN),
    draft: "Retry this exact draft after transport recovers",
    phase: {
      kind: "failed",
      turnId: "t_fail",
      reason: "Simulated transport unavailable before send reached the agent.",
    },
    notice: {
      kind: "known_failure",
      failedTurnId: "t_fail",
      messageText: "Retry this exact draft after transport recovers",
      reason: "Simulated transport unavailable before send reached the agent.",
      retryCount: 0,
    },
    sealedTurnIds: ["seed_pine_main_1", "t_fail"],
  };
}

function buildUncertainState(): ConversationSessionState {
  return {
    ...createSeededSession(PINE_MAIN),
    draft: "",
    phase: {
      kind: "uncertain_delivery",
      turnId: "t_uncertain",
      reason: "Simulated connection dropped after submit before confirmation arrived.",
    },
    notice: {
      kind: "uncertain_delivery",
      uncertainTurnId: "t_uncertain",
      messageText: "Apply the follow-up review comment once confirmed",
      reason: "Simulated connection dropped after submit before confirmation arrived.",
    },
    sealedTurnIds: ["seed_pine_main_1", "t_uncertain"],
  };
}

function staticPane(state: ConversationSessionState, density: ChatDensity, heightClass: string) {
  return (
    <div className={heightClass}>
      <ChatPane
        session={state.session}
        state={state}
        density={density}
        demoLabel="Demo · Simulated"
        onDraftChange={noop}
        onSubmit={noop}
        onStop={noop}
        onRetryKnownFailure={noop}
        onDismissNotice={noop}
        onRestoreUncertainDraft={noop}
        onDecidePermission={noop}
      />
    </div>
  );
}

export const Interactive = defineFixture({
  width: 960,
  render: () => <InteractiveHarness />,
});

export const TwoPropsDemo = defineFixture({
  width: 760,
  render: () => <TwoPropsHarness />,
});

export const Surroundings320 = defineFixture({
  width: 320,
  render: () => staticPane(buildSurroundingsState(), "compact", "h-[780px]"),
});

export const Surroundings390 = defineFixture({
  width: 390,
  render: () => staticPane(buildSurroundingsState(), "comfortable", "h-[740px]"),
});

export const Surroundings720 = defineFixture({
  width: 720,
  render: () => staticPane(buildSurroundingsState(), "comfortable", "h-[680px]"),
});

export const DesktopComfortable = defineFixture({
  width: 960,
  render: () =>
    staticPane(
      {
        ...createSeededSession(OAK_REVIEW),
        draft: "Follow up on the session key audit.\nAdd a test for case-sensitive IDs.",
      },
      "comfortable",
      "h-[700px]",
    ),
});

export const DesktopCompact = defineFixture({
  width: 960,
  render: () =>
    staticPane(
      {
        ...createSeededSession(OAK_REVIEW),
        draft: "Follow up on the session key audit.\nAdd a test for case-sensitive IDs.",
      },
      "compact",
      "h-[700px]",
    ),
});

export const Streaming320 = defineFixture({
  width: 320,
  render: () => staticPane(buildStreamingState(), "compact", "h-[640px]"),
  interact: (frame) => {
    const viewport = frame.querySelector<HTMLElement>("[data-chat-transcript-viewport]");
    if (viewport) {
      viewport.scrollTop = 0;
      viewport.dispatchEvent(new Event("scroll"));
    }
  },
});

export const KnownFailure390 = defineFixture({
  width: 390,
  render: () => staticPane(buildKnownFailureState(), "comfortable", "h-[520px]"),
});

export const UncertainDelivery390 = defineFixture({
  width: 390,
  render: () => staticPane(buildUncertainState(), "comfortable", "h-[520px]"),
});
