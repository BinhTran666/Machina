import { SlidersHorizontal } from "lucide-react";
import { useCallback, useState } from "react";
import { Button } from "../../design-system/primitives";
import { ChatPane } from "./ChatPane";
import {
  ChatSessionProvider,
  type ChatSessionRuntime,
  SIMULATED_MODELS,
  useOptionalChatSessionRuntime,
} from "./ChatSessionProvider";
import type {
  ChatDensity,
  ChatPaneChrome,
  PermissionDecision,
  RetrySource,
} from "./conversation-types";
import { createInitialDemoSessions } from "./demo-seed";
import { DemoScenarioBar } from "./DemoScenarioBar";
import type { ChatSessionRef } from "./session-identity";

export type ChatDemoProps = {
  readonly worktreeId: string;
  readonly sessionId: string;
  readonly density?: ChatDensity | undefined;
  readonly chrome?: ChatPaneChrome | undefined;
  readonly projectName?: string | undefined;
  readonly branchName?: string | undefined;
  readonly showScenarioControls?: boolean | undefined;
  readonly className?: string | undefined;
};

function formatQuotedDraft(currentDraft: string, text: string): string {
  const quoted = text
    .trim()
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
  if (quoted.length === 0) return currentDraft;
  return currentDraft.trim().length === 0 ? `${quoted}\n\n` : `${currentDraft}\n\n${quoted}\n\n`;
}

function ChatDemoInner({
  runtime,
  worktreeId,
  sessionId,
  density = "comfortable",
  chrome = "standalone",
  projectName,
  branchName,
  showScenarioControls = false,
  className,
}: ChatDemoProps & { readonly runtime: ChatSessionRuntime }) {
  const [controlsOpen, setControlsOpen] = useState(showScenarioControls);
  const activeSession: ChatSessionRef = { worktreeId, sessionId };
  const sessionState = runtime.getSessionState(activeSession);
  const isEmbedded = chrome === "embedded";

  const handleDraftChange = useCallback(
    (draft: string) => runtime.setDraft({ worktreeId, sessionId }, draft),
    [runtime, worktreeId, sessionId],
  );

  const handleQuoteText = useCallback(
    (text: string) => {
      const current = runtime.getSessionState({ worktreeId, sessionId }).draft;
      runtime.setDraft({ worktreeId, sessionId }, formatQuotedDraft(current, text));
    },
    [runtime, worktreeId, sessionId],
  );

  const handleSubmit = useCallback(
    () => runtime.submitDraft({ worktreeId, sessionId }),
    [runtime, worktreeId, sessionId],
  );

  const handleStop = useCallback(
    () => runtime.stopTurn({ worktreeId, sessionId }),
    [runtime, worktreeId, sessionId],
  );

  const handleRetryKnownFailure = useCallback(
    (source?: RetrySource | undefined) =>
      runtime.retryKnownFailure({ worktreeId, sessionId }, source),
    [runtime, worktreeId, sessionId],
  );

  const handleDismissNotice = useCallback(
    () => runtime.dismissNotice({ worktreeId, sessionId }),
    [runtime, worktreeId, sessionId],
  );

  const handleRestoreUncertainDraft = useCallback(
    () => runtime.restoreUncertainDraft({ worktreeId, sessionId }),
    [runtime, worktreeId, sessionId],
  );

  const handleDecidePermission = useCallback(
    (requestId: string, decision: PermissionDecision) =>
      runtime.decidePermission({ worktreeId, sessionId }, requestId, decision),
    [runtime, worktreeId, sessionId],
  );

  const handleStepNext = useCallback(
    () => runtime.stepNext({ worktreeId, sessionId }),
    [runtime, worktreeId, sessionId],
  );

  const lastSealedTurnId =
    sessionState.phase.kind === "cancelled" ||
    sessionState.phase.kind === "completed" ||
    sessionState.phase.kind === "failed" ||
    sessionState.phase.kind === "uncertain_delivery"
      ? sessionState.phase.turnId
      : (sessionState.sealedTurnIds[sessionState.sealedTurnIds.length - 1] ?? null);

  const handleInjectLateChunk = () => {
    if (!lastSealedTurnId) return;
    runtime.injectLateChunk({ worktreeId, sessionId }, lastSealedTurnId);
  };

  const handleResetSession = useCallback(
    () => runtime.resetSession({ worktreeId, sessionId }),
    [runtime, worktreeId, sessionId],
  );

  const controlsVisible = showScenarioControls || (!isEmbedded && controlsOpen);
  const headerExtra =
    isEmbedded || showScenarioControls ? undefined : (
      <Button
        variant="ghost"
        size="xs"
        aria-expanded={controlsOpen}
        data-chat-toggle-scenarios
        onClick={() => setControlsOpen((prev) => !prev)}
      >
        <SlidersHorizontal aria-hidden />
        Controls
      </Button>
    );

  return (
    <ChatPane
      session={activeSession}
      state={sessionState}
      density={density}
      chrome={chrome}
      demoLabel={isEmbedded ? "Simulated demo" : "Demo · Simulated"}
      models={SIMULATED_MODELS}
      selectedModelId={runtime.selectedModelId}
      onSelectModel={runtime.setSelectedModelId}
      projectName={projectName}
      branchName={branchName}
      headerExtra={headerExtra}
      className={className}
      subHeader={
        controlsVisible ? (
          <DemoScenarioBar
            sendMode={runtime.sendMode}
            playbackMode={runtime.playbackMode}
            pendingStepCount={runtime.getPendingStepCount(activeSession)}
            canInjectLateChunk={lastSealedTurnId !== null}
            rejectedEventCount={sessionState.rejectedEventCount}
            lastRejectedReason={sessionState.lastRejectedReason}
            onSendModeChange={runtime.setSendMode}
            onPlaybackModeChange={runtime.setPlaybackMode}
            onStepNext={handleStepNext}
            onInjectLateChunk={handleInjectLateChunk}
            onResetSession={handleResetSession}
          />
        ) : undefined
      }
      onDraftChange={handleDraftChange}
      onQuoteText={handleQuoteText}
      onSubmit={handleSubmit}
      onStop={handleStop}
      onRetryKnownFailure={handleRetryKnownFailure}
      onDismissNotice={handleDismissNotice}
      onRestoreUncertainDraft={handleRestoreUncertainDraft}
      onDecidePermission={handleDecidePermission}
    />
  );
}

function StandaloneChatDemo(props: ChatDemoProps) {
  const [initialSessions] = useState(createInitialDemoSessions);
  return (
    <ChatSessionProvider initialSessions={initialSessions}>
      <ConnectedChatDemo {...props} />
    </ChatSessionProvider>
  );
}

function ConnectedChatDemo(props: ChatDemoProps) {
  const runtime = useOptionalChatSessionRuntime();
  if (!runtime) return null;
  return <ChatDemoInner {...props} runtime={runtime} />;
}

/**
 * Self-contained in-memory demo wrapper around ChatPane driven by a
 * deterministic simulated agent. Reuses an ancestor ChatSessionProvider when
 * mounted above conditional slots, while remaining usable with only
 * `{ worktreeId, sessionId }`.
 */
export function ChatDemo(props: ChatDemoProps) {
  const runtime = useOptionalChatSessionRuntime();
  if (runtime) return <ChatDemoInner {...props} runtime={runtime} />;
  return <StandaloneChatDemo {...props} />;
}
