import { useState } from "react";
import { defineFixture } from "../../component-fixtures/define-fixture";
import { ChatPane } from "./ChatPane";
import { SIMULATED_MODELS } from "./ChatSessionProvider";
import { createEmptySessionState } from "./conversation-reducer";
import type { ChatDensity, ConversationSessionState } from "./conversation-types";
import type { ChatSessionRef } from "./session-identity";

const noop = () => {};

const MACHINA_MAIN: ChatSessionRef = { worktreeId: "machina", sessionId: "main" };

function buildPresentationState(draft = "give me follow up prompt"): ConversationSessionState {
  return {
    ...createEmptySessionState(MACHINA_MAIN),
    draft,
    phase: { kind: "completed", turnId: "pres_1" },
    sealedTurnIds: ["pres_1"],
    entries: [
      {
        kind: "user_message",
        id: "pres_1:user",
        turnId: "pres_1",
        text: "Review the updated dark theme alignment and summarize the remaining follow-up work.",
        timestamp: "2026-12-27T00:18:00.000Z",
      },
      {
        kind: "assistant_turn",
        id: "pres_1:assistant",
        turnId: "pres_1",
        timestamp: "2026-12-27T00:19:00.000Z",
        status: "completed",
        stopReason: "end_turn",
        simulated: true,
        toolCalls: [],
        permissionReceipts: [],
        text: [
          "The updated dark surface hierarchy works across both panes and reads much closer to the intended quiet presentation.",
          "",
          "## Recommended next steps",
          "",
          "1. **Pane sizing** keeps the composer footer inside bounded center height.",
          "2. **Recovery flow** preserves newer drafts and retries the exact outgoing text.",
          "3. **Provider state** retains session drafts across transient host loss unmounts.",
          "4. Run integration checks, inspect rendered captures, then hand off for review.",
          "",
          "Both workstreams can finish verifying their owned files independently.",
          "",
          "**Important:** Neither worktree has committed changes yet. Run `just agent verify` from the repository root before preparing any handoff branch.",
          "",
          "All local files stay untouched outside the chat feature boundary. No commits, merges or pushes were performed. Automated browser checks run headlessly on Windows.",
        ].join("\n"),
      },
    ],
  };
}

function buildStreamingState(): ConversationSessionState {
  return {
    ...createEmptySessionState(MACHINA_MAIN),
    draft: "Check narrow toolbar wrapping while streaming",
    phase: { kind: "streaming", turnId: "pres_stream" },
    entries: [
      {
        kind: "user_message",
        id: "pres_stream:user",
        turnId: "pres_stream",
        text: "Walk through the unmount interruption invariants step by step.",
        timestamp: "2026-12-27T00:21:00.000Z",
      },
      {
        kind: "assistant_turn",
        id: "pres_stream:assistant",
        turnId: "pres_stream",
        timestamp: "2026-12-27T00:21:04.000Z",
        status: "streaming",
        simulated: true,
        toolCalls: [],
        permissionReceipts: [],
        text: [
          "Tracing unmount handling for an active simulated turn:",
          "",
          "1. **Pending sends** seal immediately and report uncertain delivery without auto-replay.",
          "2. **Streaming replies** cancel in-flight output and keep drafts intact.",
        ].join("\n"),
      },
    ],
  };
}

function buildPermissionState(): ConversationSessionState {
  return {
    ...createEmptySessionState(MACHINA_MAIN),
    draft: "Draft preserved beneath approval card",
    phase: { kind: "waiting_for_permission", turnId: "pres_perm", requestId: "req_pres_1" },
    entries: [
      {
        kind: "user_message",
        id: "pres_perm:user",
        turnId: "pres_perm",
        text: "Run the simulated targeted test command for session sealing.",
        timestamp: "2026-12-27T00:22:00.000Z",
      },
      {
        kind: "assistant_turn",
        id: "pres_perm:assistant",
        turnId: "pres_perm",
        timestamp: "2026-12-27T00:22:02.000Z",
        status: "waiting_for_permission",
        simulated: true,
        permissionReceipts: [],
        text: "Waiting for your explicit decision before continuing this simulated step.",
        toolCalls: [
          {
            id: "pres_perm:cmd",
            turnId: "pres_perm",
            name: "run_command",
            kind: "command",
            target: "apps/desktop/src/features/chat/chat-state.test.mjs",
            summary: "Run chat state unit checks",
            status: "awaiting_permission",
            output: "",
            simulated: true,
          },
        ],
      },
    ],
    pendingPermission: {
      requestId: "req_pres_1",
      turnId: "pres_perm",
      toolCallId: "pres_perm:cmd",
      session: MACHINA_MAIN,
      action: "Run simulated test suite",
      target: "apps/desktop/src/features/chat/chat-state.test.mjs",
      rationale: "Simulated command requires explicit approval before continuing.",
      commandPreview: "node --test apps/desktop/src/features/chat/chat-state.test.mjs",
      simulated: true,
      resolution: { status: "pending" },
    },
  };
}

function EmbeddedPreview({
  initialState,
  heightClass,
  density = "comfortable",
}: {
  readonly initialState: ConversationSessionState;
  readonly heightClass: string;
  readonly density?: ChatDensity | undefined;
}) {
  const [draft, setDraft] = useState(initialState.draft);
  const [selectedModelId, setSelectedModelId] = useState(SIMULATED_MODELS[0]?.id ?? "atlas-4.2");

  return (
    <div className={heightClass}>
      <ChatPane
        session={initialState.session}
        state={{ ...initialState, draft }}
        density={density}
        chrome="embedded"
        demoLabel="Simulated demo"
        models={SIMULATED_MODELS}
        selectedModelId={selectedModelId}
        onSelectModel={setSelectedModelId}
        projectName="Machina"
        branchName="master"
        onDraftChange={setDraft}
        onQuoteText={(text) =>
          setDraft((prev) => (prev.trim().length === 0 ? `> ${text}` : `${prev}\n\n> ${text}`))
        }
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

export const Center770 = defineFixture({
  width: 770,
  render: () => <EmbeddedPreview initialState={buildPresentationState()} heightClass="h-[760px]" />,
});

export const Center390 = defineFixture({
  width: 390,
  render: () => <EmbeddedPreview initialState={buildPresentationState()} heightClass="h-[740px]" />,
});

export const Center320 = defineFixture({
  width: 320,
  render: () => (
    <EmbeddedPreview
      initialState={buildPresentationState()}
      heightClass="h-[720px]"
      density="compact"
    />
  ),
});

export const Center770WithStop = defineFixture({
  width: 770,
  render: () => <EmbeddedPreview initialState={buildStreamingState()} heightClass="h-[720px]" />,
});

export const Center320WithPermission = defineFixture({
  width: 320,
  render: () => (
    <EmbeddedPreview
      initialState={buildPermissionState()}
      heightClass="h-[780px]"
      density="compact"
    />
  ),
});
