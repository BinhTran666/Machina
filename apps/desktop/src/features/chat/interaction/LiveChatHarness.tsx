import { ChevronDown } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AttachmentId, SessionScope } from "../../../bindings/bindings";
import { modKeyLabel } from "../../../design-system/platform-keys";
import { Button } from "../../../design-system/primitives";
import { ChatSessionProvider, useLiveChatController } from "../ChatSessionProvider";
import { MessageComposer } from "../MessageComposer";
import { selection } from "../session-codec";
import type { ChatReply } from "../session-contract";
import { isSameSession, toSessionKey } from "../session-identity";
import {
  FIFTH_SCOPE,
  FULL_LIVE_CAPS,
  HARNESS_SESSIONS,
  makeHarnessEvent,
  mapComposerNotice,
  mapComposerPhase,
  SAMPLE_ATTACHMENTS,
  SAMPLE_MODELS,
  WIN_SCOPE,
  WSL_A2_SCOPE,
  WSL_SCOPE,
} from "./live-harness-scopes";
import { EMPTY_CAPABILITIES, formatHostLabel } from "./live-session-errors";
import type { LiveChatController, LiveSessionState } from "./live-session-types";
import { LiveHarnessControls } from "./LiveHarnessControls";
import { LiveTranscriptView } from "./LiveTranscriptView";
import { createScriptedHostClient, type ScriptedHostClient } from "./scripted-host-client";

export { FIFTH_SCOPE, FULL_LIVE_CAPS, WIN_SCOPE, WSL_SCOPE };

export type LiveChatHarnessReadyContext = {
  readonly client: ScriptedHostClient;
  readonly controller: LiveChatController;
};

export type LiveChatHarnessProps = {
  readonly initialSession?: SessionScope | undefined;
  readonly showControls?: boolean | undefined;
  readonly clientFactory?: (() => ScriptedHostClient) | undefined;
  readonly onSeed?: ((client: ScriptedHostClient) => void) | undefined;
  readonly onReady?: ((ctx: LiveChatHarnessReadyContext) => Promise<void> | void) | undefined;
  readonly heightClass?: string | undefined;
};

function LiveChatHarnessInner({
  client,
  initialSession = WIN_SCOPE,
  showControls = false,
  onReady,
  onColdRemount,
  heightClass = "h-[680px]",
}: {
  readonly client: ScriptedHostClient;
  readonly initialSession?: SessionScope | undefined;
  readonly showControls?: boolean | undefined;
  readonly onReady?: ((ctx: LiveChatHarnessReadyContext) => Promise<void> | void) | undefined;
  readonly onColdRemount: () => void;
  readonly heightClass?: string | undefined;
}) {
  const controller = useLiveChatController();
  const [activeScope, setActiveScope] = useState<SessionScope>(initialSession);
  const [selectedAttachments, setSelectedAttachments] = useState<readonly AttachmentId[]>([]);
  const [focusReturnToken, setFocusReturnToken] = useState(0);
  const [commandCount, setCommandCount] = useState(() => client.getRecordedCommands().length);
  const [commandsOpen, setCommandsOpen] = useState(false);
  const seqRef = useRef<Map<string, number>>(new Map());
  const mountedRef = useRef(false);

  const nextSeq = useCallback((scope: SessionScope) => {
    const key = toSessionKey(scope);
    const seq = (seqRef.current.get(key) ?? 1) + 1;
    seqRef.current.set(key, seq);
    return seq;
  }, []);

  useEffect(
    () => client.onCommandRecorded(() => setCommandCount(client.getRecordedCommands().length)),
    [client],
  );

  useEffect(() => {
    if (mountedRef.current) return;
    mountedRef.current = true;
    const init = async () => {
      for (const item of HARNESS_SESSIONS) {
        const isFifth = item.scope.providerId === "fifth";
        const caps = isFifth ? EMPTY_CAPABILITIES : FULL_LIVE_CAPS;
        const model = isFifth ? null : selection({ modelId: "local-fast", effort: "low" });
        await controller.connectSession(item.scope, {
          capabilities: caps,
          model,
          modelOptions: isFifth ? [] : SAMPLE_MODELS,
        });
        const seq = controller.getSessionState(item.scope).lastEventSequence;
        seqRef.current.set(toSessionKey(item.scope), Math.max(1, seq));
        if (seq === 0) {
          client.enqueueEvent(
            makeHarnessEvent(item.scope, 1, { kind: "ready", capabilities: caps, model }),
          );
        }
      }
      await onReady?.({ client, controller });
    };
    void init();
  }, [client, controller, onReady]);

  const state = controller.getSessionState(activeScope);
  const draftState = controller.getDraftState(activeScope);
  const view = controller.getChatView(activeScope);
  const latestTurn = state.turns[state.turns.length - 1];
  const bumpFocus = useCallback(() => setFocusReturnToken((n) => n + 1), []);

  const handleReply = useCallback(
    (reply: ChatReply) => {
      void controller.replyToPending(activeScope, reply).finally(bumpFocus);
    },
    [activeScope, bumpFocus, controller],
  );

  const liveControls = useMemo(
    () => ({
      capabilities: state.capabilities,
      connectionStatus: state.connectionStatus,
      modelOptions: state.modelOptions,
      selectedModel: state.model,
      onSelectModel: (model: NonNullable<LiveSessionState["model"]>) =>
        void controller.selectModel(activeScope, model),
      availableAttachments: SAMPLE_ATTACHMENTS,
      selectedAttachments,
      onToggleAttachment: (id: AttachmentId) =>
        setSelectedAttachments((prev) =>
          prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
        ),
      contextUsage: latestTurn?.context ?? null,
      queuedFollowUps: state.queuedFollowUps,
      queuePaused: state.queuePaused,
      queuePauseReason: state.queuePauseReason,
      onQueueFollowUp: () => void controller.queueFollowUp(activeScope, selectedAttachments),
      onSteerTurn: () => void controller.steerTurn(activeScope, selectedAttachments),
      onResumeQueue: () => void controller.resumeQueue(activeScope),
      onRemoveQueuedFollowUp: (id: string) => controller.removeQueuedFollowUp(activeScope, id),
      onRestoreQueuedFollowUp: (id: string) => {
        controller.restoreQueuedFollowUp(activeScope, id);
        bumpFocus();
      },
      stopPending: state.stopPending,
      notice: state.notice,
      canResync: state.canResync,
      onResync: () => void controller.resyncSession(activeScope),
      hostLabel: formatHostLabel(activeScope.host),
      providerLabel: activeScope.providerId,
      connectionLabel: state.connectionStatus === "ready" ? "connected" : state.connectionStatus,
      shortcutHint:
        state.connectionStatus === "stale" || state.connectionStatus === "disconnected"
          ? "Resync to send"
          : state.activeTurn && state.capabilities.steer
            ? `${modKeyLabel()}+Enter to steer`
            : "Enter to send",
      focusReturnToken,
    }),
    [
      activeScope,
      bumpFocus,
      controller,
      focusReturnToken,
      latestTurn?.context,
      selectedAttachments,
      state,
    ],
  );

  const recordedCommands = client.getRecordedCommands();

  return (
    <div
      data-chat-pane
      data-chat-host-kind={activeScope.host.kind}
      data-chat-session-key={toSessionKey(activeScope)}
      data-chat-connection-status={state.connectionStatus}
      data-chat-rejected-events={state.rejectedEventCount}
      className={`chat-canvas-surface flex w-full min-w-0 flex-col overflow-hidden rounded-lg border border-line text-fg ${heightClass}`}
    >
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-line-subtle bg-surface px-3 py-2">
        <div
          role="group"
          aria-label="Live session switcher"
          className="flex flex-wrap items-center gap-1"
        >
          {HARNESS_SESSIONS.map((item) => {
            const active = isSameSession(activeScope, item.scope);
            return (
              <Button
                key={item.id}
                variant={active ? "secondary" : "ghost"}
                size="xs"
                aria-pressed={active}
                data-live-session-tab={item.id}
                onClick={() => setActiveScope(item.scope)}
              >
                {item.label}
              </Button>
            );
          })}
        </div>
        <span data-recorded-command-count className="text-xs text-fg-muted tabular-nums">
          Cmds: {commandCount}
        </span>
      </header>

      {showControls ? (
        <LiveHarnessControls
          client={client}
          activeScope={activeScope}
          state={state}
          nextSeq={nextSeq}
          onDisconnect={() => controller.disconnectSession(activeScope, "Host disconnected.")}
          onReconnect={() => {
            void controller.connectSession(WSL_A2_SCOPE, {
              capabilities: FULL_LIVE_CAPS,
              modelOptions: SAMPLE_MODELS,
            });
            setActiveScope(WSL_A2_SCOPE);
          }}
          onColdRemount={onColdRemount}
          onToggleCommands={() => setCommandsOpen((prev) => !prev)}
        />
      ) : null}

      {commandsOpen ? (
        <pre
          data-recorded-commands
          className="m-0 max-h-24 shrink-0 overflow-auto border-b border-line-subtle bg-canvas px-2 py-1 font-mono text-xs text-fg-muted"
        >
          {JSON.stringify(
            recordedCommands.map((c) => ({ host: c.scope.host.kind, kind: c.command.kind })),
            null,
            0,
          )}
        </pre>
      ) : null}

      <LiveTranscriptView view={view} state={state} onReply={handleReply} />

      <MessageComposer
        key={`live-composer:${toSessionKey(activeScope)}`}
        session={activeScope}
        draft={draftState.draft}
        draftSelection={draftState.selection}
        onDraftSelectionChange={(sel) => controller.setDraftSelection(activeScope, sel)}
        phase={mapComposerPhase(state)}
        notice={mapComposerNotice(state)}
        liveControls={liveControls}
        pickerSlot={
          <Button
            variant="ghost"
            size="xs"
            data-stub-picker
            aria-label="Agent picker slot"
            title="Toggle Windows / WSL scope (fixture slot)"
            onClick={() =>
              setActiveScope((prev) => (isSameSession(prev, WIN_SCOPE) ? WSL_SCOPE : WIN_SCOPE))
            }
          >
            {activeScope.providerId}
            <ChevronDown aria-hidden className="size-3" />
          </Button>
        }
        onDraftChange={(draft) => controller.setDraft(activeScope, draft)}
        onSubmit={() => {
          void controller.submitDraft(activeScope, selectedAttachments);
          setSelectedAttachments([]);
        }}
        onStop={() => {
          void controller.stopTurn(activeScope);
          bumpFocus();
        }}
        onRetryKnownFailure={(source) => void controller.retryKnownFailure(activeScope, source)}
        onDismissNotice={() => {
          controller.dismissNotice(activeScope);
          bumpFocus();
        }}
        onRestoreUncertainDraft={() => {
          controller.restoreUncertainDraft(activeScope);
          bumpFocus();
        }}
      />
    </div>
  );
}

/** Harness mounting real ChatSessionProvider + MessageComposer against a scripted host client. */
export function LiveChatHarness({ clientFactory, onSeed, ...props }: LiveChatHarnessProps) {
  const [remountKey, setRemountKey] = useState(0);
  const [client] = useState<ScriptedHostClient>(() => {
    const created = clientFactory ? clientFactory() : createScriptedHostClient();
    onSeed?.(created);
    return created;
  });

  return (
    <ChatSessionProvider
      key={remountKey}
      hostClient={client}
      snapshotSource={client.snapshotSource}
      draftSaveDebounceMs={0}
    >
      <LiveChatHarnessInner
        client={client}
        initialSession={props.initialSession}
        showControls={props.showControls}
        onReady={props.onReady}
        onColdRemount={() => setRemountKey((k) => k + 1)}
        heightClass={props.heightClass}
      />
    </ChatSessionProvider>
  );
}
