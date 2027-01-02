import { Play, Plus, RotateCw, WifiOff } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AttachmentId, ExecutionHost, ModelSelection } from "../bindings/bindings";
import { modKeyLabel } from "../design-system/platform-keys";
import { Button } from "../design-system/primitives";
import {
  type AgentHostClient,
  type AgentSelection,
  type ChatDensity,
  ChatPane,
  formatHostLabel,
  formatQuotedDraft,
  formatSessionError,
  type MessageComposerLiveControls,
  toSessionKey,
  useLiveChatController,
} from "../features/chat";
import {
  AgentPicker,
  getProviderProfileMeta,
  type HostOption,
  isProfileChangeForActiveSession,
  isSameExecutionHost,
} from "../features/chat/agent-picker";
import {
  type ProductionSessionEntry,
  type ProductionWorktreeEntry,
  toHostId,
} from "./workspace-state";

export type LiveSessionSlotProps = {
  readonly worktree: ProductionWorktreeEntry;
  readonly sessionEntry: ProductionSessionEntry;
  readonly hosts: readonly ExecutionHost[];
  readonly hostClient: AgentHostClient;
  readonly density?: ChatDensity | undefined;
  readonly onStartSession: (
    worktreeId: string,
    sessionId: string,
    selection: AgentSelection,
  ) => void;
  readonly onLaunchNewProfileSession: (worktreeId: string, selection: AgentSelection) => void;
  readonly onReconnectSession: (worktreeId: string, sessionId: string) => void;
};

function isSameModel(a: ModelSelection | null, b: ModelSelection | null): boolean {
  if (a === null || b === null) return a === b;
  return a.modelId === b.modelId && a.effort === b.effort;
}

/**
 * Production session host mounted in Workbench's center slot.
 * Renders AgentPicker discovery before launch, then ChatPane (mode="live")
 * backed by the injected AgentHostClient and LiveChatController.
 */
export function LiveSessionSlot({
  worktree,
  sessionEntry,
  hosts,
  hostClient,
  density = "comfortable",
  onStartSession,
  onLaunchNewProfileSession,
  onReconnectSession,
}: LiveSessionSlotProps) {
  const controller = useLiveChatController();
  const [setupHost, setSetupHost] = useState<ExecutionHost>(worktree.host);
  const [setupSelection, setSetupSelection] = useState<AgentSelection | null>(null);
  const [pendingNewProfile, setPendingNewProfile] = useState<AgentSelection | null>(null);
  const [selectedAttachments, setSelectedAttachments] = useState<readonly AttachmentId[]>([]);
  const [focusReturnToken, setFocusReturnToken] = useState(0);
  const initiatedScopesRef = useRef<Set<string>>(new Set());

  const hostOptions = useMemo<readonly HostOption[]>(
    () => hosts.map((host) => ({ id: toHostId(host), host, label: formatHostLabel(host) })),
    [hosts],
  );

  const scope = sessionEntry.scope;
  const scopeKey = scope ? toSessionKey(scope) : null;

  useEffect(() => {
    if (!scope || !scopeKey) return;
    if (initiatedScopesRef.current.has(scopeKey)) return;
    const current = controller.getSessionState(scope);
    if (current.connectionStatus !== "idle") {
      initiatedScopesRef.current.add(scopeKey);
      return;
    }
    initiatedScopesRef.current.add(scopeKey);
    let cancelled = false;
    void controller
      .connectSession(scope, {
        capabilities: sessionEntry.capabilities ?? undefined,
        model: sessionEntry.initialModel,
        modelOptions: sessionEntry.modelOptions,
      })
      .finally(() => {
        if (cancelled) {
          initiatedScopesRef.current.delete(scopeKey);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [
    controller,
    scope,
    scopeKey,
    sessionEntry.capabilities,
    sessionEntry.initialModel,
    sessionEntry.modelOptions,
  ]);

  const bumpFocus = useCallback(() => setFocusReturnToken((n) => n + 1), []);

  if (!scope) {
    return (
      <div
        data-slot="session-setup-panel"
        className="flex min-h-0 flex-1 flex-col overflow-y-auto bg-canvas p-4 text-fg sm:p-6"
      >
        <div className="mx-auto flex w-full max-w-xl flex-col gap-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <h2 className="m-0 text-sm font-semibold text-fg">
                {worktree.name} / {sessionEntry.title}
              </h2>
              <p className="mt-0.5 mb-0 text-xs text-fg-muted">
                Choose a host coding agent, profile, and model to start this live session.
              </p>
            </div>
            <Button
              variant="default"
              size="sm"
              data-start-session
              disabled={setupSelection === null}
              onClick={() => {
                if (!setupSelection) return;
                onStartSession(worktree.id, sessionEntry.id, setupSelection);
              }}
            >
              <Play aria-hidden className="size-3.5" />
              Start session
            </Button>
          </div>

          <AgentPicker
            inline
            host={setupHost}
            hosts={hostOptions}
            onHostChange={setSetupHost}
            worktreeId={worktree.path}
            client={hostClient}
            selection={setupSelection}
            onSelectionChange={setSetupSelection}
            density={density}
          />
        </div>
      </div>
    );
  }

  const state = controller.getSessionState(scope);
  const draftState = controller.getDraftState(scope);
  const rawView = controller.getChatView(scope);
  const view = {
    ...rawView,
    onReply: (reply: Parameters<typeof rawView.onReply>[0]) => {
      void controller.replyToPending(scope, reply).finally(bumpFocus);
    },
  };
  const latestTurn = state.turns[state.turns.length - 1];
  const providerMeta = getProviderProfileMeta(scope.providerId);
  const baseSelection = sessionEntry.activeSelection;
  const effectiveActiveSelection: AgentSelection | null =
    baseSelection &&
    state.model !== null &&
    baseSelection.entry.capabilities.modelSelection &&
    !isSameModel(baseSelection.model, state.model)
      ? { ...baseSelection, model: state.model }
      : baseSelection;

  const handlePickerSelection = (next: AgentSelection | null) => {
    if (!next) {
      setPendingNewProfile(null);
      return;
    }
    if (isProfileChangeForActiveSession(scope, next)) {
      setPendingNewProfile(next);
      return;
    }
    setPendingNewProfile(null);
    if (
      isSameExecutionHost(next.query.host, scope.host) &&
      next.model !== null &&
      !isSameModel(next.model, state.model) &&
      state.capabilities.modelSelection
    ) {
      void controller.selectModel(scope, next.model);
    }
  };

  const liveControls: MessageComposerLiveControls = {
    capabilities: state.capabilities,
    connectionStatus: state.connectionStatus,
    modelOptions: state.modelOptions.length > 0 ? state.modelOptions : sessionEntry.modelOptions,
    selectedModel: state.model,
    onSelectModel: (model) => {
      void controller.selectModel(scope, model);
    },
    availableAttachments: [],
    selectedAttachments,
    onToggleAttachment: (attachmentId) =>
      setSelectedAttachments((prev) =>
        prev.includes(attachmentId)
          ? prev.filter((item) => item !== attachmentId)
          : [...prev, attachmentId],
      ),
    contextUsage: latestTurn?.context ?? null,
    queuedFollowUps: state.queuedFollowUps,
    queuePaused: state.queuePaused,
    queuePauseReason: state.queuePauseReason,
    onQueueFollowUp: () => {
      void controller.queueFollowUp(scope, selectedAttachments);
      setSelectedAttachments([]);
    },
    onSteerTurn: () => {
      void controller.steerTurn(scope, selectedAttachments);
      setSelectedAttachments([]);
    },
    onResumeQueue: () => {
      void controller.resumeQueue(scope);
    },
    onRemoveQueuedFollowUp: (id) => controller.removeQueuedFollowUp(scope, id),
    onRestoreQueuedFollowUp: (id) => {
      controller.restoreQueuedFollowUp(scope, id);
      bumpFocus();
    },
    stopPending: state.stopPending,
    notice: state.notice,
    canResync: state.canResync,
    canSteerActiveTurn: state.activeTurnSteerable && !state.stopPending,
    onResync: () => {
      void controller.resyncSession(scope);
    },
    hostLabel: formatHostLabel(scope.host),
    providerLabel: `${providerMeta.displayName} · #${scope.profileId}`,
    connectionLabel: state.connectionStatus === "ready" ? "connected" : state.connectionStatus,
    shortcutHint:
      state.connectionStatus === "disconnected"
        ? "Reconnect to send"
        : state.connectionStatus === "stale"
          ? state.canResync
            ? "Resync to send"
            : "Reconnect to continue"
          : state.activeTurn &&
              state.capabilities.steer &&
              state.activeTurnSteerable &&
              !state.stopPending
            ? `${modKeyLabel()}+Enter to steer`
            : "Enter to send",
    focusReturnToken,
  };

  const showReconnectBanner =
    state.connectionStatus === "disconnected" ||
    (state.connectionStatus === "stale" && !state.canResync);
  const reconnectBannerText =
    state.connectionStatus === "stale"
      ? "Session history is out of sync and no snapshot source can restore it. Reconnect to start a fresh attempt."
      : state.sessionError
        ? formatSessionError(state.sessionError)
        : "Session disconnected. No messages will be sent until you reconnect.";

  const subHeader = (
    <>
      {showReconnectBanner ? (
        <div
          role="status"
          data-live-disconnected-banner
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-line-subtle bg-elevated px-3 py-2 text-xs text-fg"
        >
          <div className="flex min-w-0 items-center gap-2">
            <WifiOff aria-hidden className="size-3.5 shrink-0 text-error" />
            <span className="min-w-0 break-words text-fg-muted">{reconnectBannerText}</span>
          </div>
          <Button
            variant="default"
            size="xs"
            data-live-reconnect
            onClick={() => onReconnectSession(worktree.id, sessionEntry.id)}
          >
            <RotateCw aria-hidden className="size-3.5" />
            Reconnect
          </Button>
        </div>
      ) : null}
      {pendingNewProfile ? (
        <div
          role="status"
          data-live-new-profile-bar
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-line-subtle bg-surface px-3 py-1.5 text-xs text-fg"
        >
          <span className="min-w-0 break-words text-fg-muted">
            Selected{" "}
            <span className="font-medium text-fg">
              {getProviderProfileMeta(pendingNewProfile.entry.providerId).displayName} ·{" "}
              {pendingNewProfile.entry.profileLabel}
            </span>{" "}
            for a new session.
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button variant="ghost" size="xs" onClick={() => setPendingNewProfile(null)}>
              Dismiss
            </Button>
            <Button
              variant="secondary"
              size="xs"
              data-live-launch-new-profile
              onClick={() => {
                const chosen = pendingNewProfile;
                setPendingNewProfile(null);
                onLaunchNewProfileSession(worktree.id, chosen);
              }}
            >
              <Plus aria-hidden className="size-3.5" />
              Start new session
            </Button>
          </div>
        </div>
      ) : null}
    </>
  );

  return (
    <ChatPane
      mode="live"
      view={view}
      state={state}
      draft={draftState.draft}
      draftSelection={draftState.selection}
      onDraftSelectionChange={(sel) => controller.setDraftSelection(scope, sel)}
      liveControls={liveControls}
      density={density}
      chrome="embedded"
      projectName={worktree.repositoryName}
      branchName={worktree.branch}
      subHeader={subHeader}
      pickerSlot={
        <AgentPicker
          host={scope.host}
          hosts={hostOptions}
          worktreeId={scope.worktreeId}
          client={hostClient}
          selection={pendingNewProfile ?? effectiveActiveSelection ?? undefined}
          onSelectionChange={handlePickerSelection}
          activeSession={scope}
          compactTrigger={state.capabilities.modelSelection}
          density={density}
        />
      }
      onDraftChange={(draft) => controller.setDraft(scope, draft)}
      onQuoteText={(text) => {
        const current = controller.getDraftState(scope).draft;
        controller.setDraft(scope, formatQuotedDraft(current, text));
        bumpFocus();
      }}
      onSubmit={() => {
        void controller.submitDraft(scope, selectedAttachments);
        setSelectedAttachments([]);
      }}
      onStop={() => {
        void controller.stopTurn(scope);
        bumpFocus();
      }}
      onRetryKnownFailure={(source) => {
        void controller.retryKnownFailure(scope, source);
      }}
      onDismissNotice={() => {
        controller.dismissNotice(scope);
        bumpFocus();
      }}
      onRestoreUncertainDraft={() => {
        controller.restoreUncertainDraft(scope);
        bumpFocus();
      }}
    />
  );
}
