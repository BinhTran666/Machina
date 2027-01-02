import { useState } from "react";
import type { SessionScope } from "../../bindings/bindings";
import { defineFixture } from "../../component-fixtures/define-fixture";
import { EMPTY_CAPABILITIES } from "./interaction/live-session-errors";
import {
  createLiveChatStore,
  projectChatView,
  reduceLiveChatStore,
  selectLiveSessionState,
} from "./interaction/live-session-reducer";
import type {
  LiveSessionState,
  MessageComposerLiveControls,
} from "./interaction/live-session-types";
import { LiveChatPane } from "./LiveChatPane";
import { decodeCatalogReply, decodeSessionScope } from "./session-codec";
import type { ChatView } from "./session-contract";
import { decodeEventFrame } from "./session-frames";

const noop = () => {};

const SCOPE: SessionScope = decodeSessionScope({
  host: { kind: "windows" },
  worktreeId: "Oak/a",
  providerId: "opencode",
  profileId: 1,
  sessionId: "fixture-live",
  attemptId: "a1",
});

const CAPS = {
  ...EMPTY_CAPABILITIES,
  resume: true,
  queue: true,
  permissions: true,
  input: true,
  modelSelection: true,
};

const CATALOG = decodeCatalogReply({
  query: {
    protocolVersion: 1,
    host: { kind: "windows" },
    worktreeId: "Oak/a",
    attemptId: "fixture",
  },
  entries: [
    {
      providerId: "opencode",
      profileId: 1,
      profileLabel: "Work",
      installation: "ready",
      cliVersion: "2.4.1",
      account: "unsupported",
      source: "builtIn",
      adapter: "ready",
      adapterVersion: "2.4.1",
      adapterAccount: "unknown",
      capabilities: CAPS,
      models: [{ modelId: "oc-fast", efforts: ["low", "high"] }],
    },
  ],
});

const MODEL_OPTIONS = CATALOG.entries[0]?.models ?? [];
const INITIAL_MODEL = MODEL_OPTIONS[0]
  ? { modelId: MODEL_OPTIONS[0].modelId, effort: "low" }
  : null;

function buildLiveControls(
  state: LiveSessionState,
  connectionLabel: string,
): MessageComposerLiveControls {
  return {
    capabilities: state.capabilities,
    connectionStatus: state.connectionStatus,
    modelOptions: state.modelOptions,
    selectedModel: state.model,
    availableAttachments: [],
    selectedAttachments: [],
    onToggleAttachment: noop,
    contextUsage: null,
    queuedFollowUps: state.queuedFollowUps,
    queuePaused: state.queuePaused,
    queuePauseReason: state.queuePauseReason,
    onQueueFollowUp: noop,
    onSteerTurn: noop,
    onResumeQueue: noop,
    onRemoveQueuedFollowUp: noop,
    onRestoreQueuedFollowUp: noop,
    stopPending: state.stopPending,
    notice: state.notice,
    hostLabel: "Windows",
    providerLabel: "OpenCode · #1",
    connectionLabel,
    shortcutHint: "Enter to send",
  };
}

function buildState(variant: "ready" | "pending" | "error"): {
  readonly state: LiveSessionState;
  readonly view: ChatView;
} {
  let store = reduceLiveChatStore(createLiveChatStore(), {
    type: "ensure_session",
    scope: SCOPE,
    connectionStatus: "ready",
    capabilities: CAPS,
    model: INITIAL_MODEL,
    modelOptions: MODEL_OPTIONS,
  });
  const turn = { turnId: "t1", submissionId: "s1" };
  const events = [
    decodeEventFrame({
      protocolVersion: 1,
      scope: SCOPE,
      sequence: 1,
      event: { kind: "ready", capabilities: CAPS, model: INITIAL_MODEL },
    }),
    decodeEventFrame({
      protocolVersion: 1,
      scope: SCOPE,
      sequence: 2,
      event: {
        kind: "turn",
        turn,
        update: {
          kind: "tool",
          toolCallId: "tool-1",
          title: "Inspect workspace",
          status: variant === "pending" ? "running" : "completed",
          output: "Checked workspace files.",
        },
      },
    }),
    decodeEventFrame({
      protocolVersion: 1,
      scope: SCOPE,
      sequence: 3,
      event: {
        kind: "turn",
        turn,
        update: {
          kind: "text",
          delta:
            variant === "pending"
              ? "Requesting approval to apply the edit."
              : "Repository inspection complete.",
        },
      },
    }),
  ];
  for (const frame of events) {
    store = reduceLiveChatStore(store, { type: "apply_event_frame", scope: SCOPE, frame });
  }
  if (variant === "pending") {
    store = reduceLiveChatStore(store, {
      type: "apply_event_frame",
      scope: SCOPE,
      frame: decodeEventFrame({
        protocolVersion: 1,
        scope: SCOPE,
        sequence: 4,
        event: {
          kind: "turn",
          turn,
          update: {
            kind: "permissionRequested",
            requestId: "req-1",
            toolCallId: "tool-1",
            action: "Write file",
            target: "src/lib.rs",
          },
        },
      }),
    });
  } else if (variant === "error") {
    store = reduceLiveChatStore(store, {
      type: "apply_event_frame",
      scope: SCOPE,
      frame: decodeEventFrame({
        protocolVersion: 1,
        scope: SCOPE,
        sequence: 4,
        event: { kind: "error", error: "interrupted" },
      }),
    });
    store = reduceLiveChatStore(store, {
      type: "set_connection_status",
      scope: SCOPE,
      status: "disconnected",
      error: "interrupted",
    });
  } else {
    store = reduceLiveChatStore(store, {
      type: "apply_event_frame",
      scope: SCOPE,
      frame: decodeEventFrame({
        protocolVersion: 1,
        scope: SCOPE,
        sequence: 4,
        event: { kind: "turn", turn, update: { kind: "completed", reason: "endTurn" } },
      }),
    });
  }
  return {
    state: selectLiveSessionState(store, SCOPE),
    view: projectChatView(store, SCOPE, noop),
  };
}

function LivePaneFixtureStage({
  variant,
  chrome,
}: {
  readonly variant: "ready" | "pending" | "error";
  readonly chrome: "standalone" | "embedded";
}) {
  const [draft, setDraft] = useState("");
  const { state, view } = buildState(variant);
  const label = variant === "error" ? "disconnected" : "connected";
  return (
    <div className="h-[540px] w-full">
      <LiveChatPane
        mode="live"
        view={view}
        state={state}
        draft={draft}
        liveControls={buildLiveControls(state, label)}
        chrome={chrome}
        projectName="Oak"
        branchName="main"
        onDraftChange={setDraft}
        onSubmit={noop}
        onStop={noop}
        onRetryKnownFailure={noop}
        onDismissNotice={noop}
        onRestoreUncertainDraft={noop}
      />
    </div>
  );
}

export const StandaloneReady = defineFixture({
  width: 720,
  render: () => <LivePaneFixtureStage variant="ready" chrome="standalone" />,
});

export const EmbeddedPendingApproval = defineFixture({
  width: 720,
  render: () => <LivePaneFixtureStage variant="pending" chrome="embedded" />,
});

export const ErrorNotice = defineFixture({
  width: 720,
  render: () => <LivePaneFixtureStage variant="error" chrome="standalone" />,
});
