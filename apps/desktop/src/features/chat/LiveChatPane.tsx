import "./chat-surfaces.css";
import { type ReactNode, useMemo, useRef } from "react";
import { cn } from "../../design-system/cn";
import { TruncatedLabel } from "../../design-system/primitives";
import type { ChatDensity, ChatPaneChrome, RetrySource } from "./conversation-types";
import { mapLiveComposerNotice, mapLiveComposerPhase } from "./interaction/live-composer-mapping";
import { formatHostLabel } from "./interaction/live-session-errors";
import type {
  DraftSelection,
  LiveSessionState,
  MessageComposerLiveControls,
} from "./interaction/live-session-types";
import { MessageComposer } from "./MessageComposer";
import type { ChatView } from "./session-contract";
import { formatSessionBadge, toSessionKey } from "./session-identity";
import { AgentTranscript } from "./transcript/AgentTranscript";
import { toTurnKey, type TranscriptAttachment } from "./transcript/transcript-projection";

export type LiveChatPaneProps = {
  readonly mode: "live";
  readonly view: ChatView;
  readonly state: LiveSessionState;
  readonly draft: string;
  readonly draftSelection?: DraftSelection | null | undefined;
  readonly onDraftSelectionChange?: ((selection: DraftSelection) => void) | undefined;
  readonly liveControls: MessageComposerLiveControls;
  readonly density?: ChatDensity | undefined;
  readonly chrome?: ChatPaneChrome | undefined;
  readonly projectName?: string | undefined;
  readonly branchName?: string | undefined;
  readonly headerExtra?: ReactNode | undefined;
  readonly subHeader?: ReactNode | undefined;
  readonly pickerSlot?: ReactNode | undefined;
  readonly footerSlot?: ReactNode | undefined;
  readonly turnAttachments?: Readonly<Record<string, readonly TranscriptAttachment[]>> | undefined;
  readonly className?: string | undefined;
  readonly onDraftChange: (draft: string) => void;
  readonly onQuoteText?: ((text: string) => void) | undefined;
  readonly onSubmit: () => void;
  readonly onStop: () => void;
  readonly onRetryKnownFailure: (source?: RetrySource | undefined) => void;
  readonly onDismissNotice: () => void;
  readonly onRestoreUncertainDraft: () => void;
};

type LiveBadgeMeta = {
  readonly label: string;
  readonly className: string;
};

const HEADER_PADDING: Record<ChatDensity, string> = {
  compact: "px-2.5 py-1.5",
  comfortable: "px-3 py-2",
};

function resolveLiveStatusBadge(state: LiveSessionState): LiveBadgeMeta {
  if (state.connectionStatus === "disconnected") {
    return { label: "Disconnected", className: "border-error bg-surface text-error" };
  }
  if (state.connectionStatus === "stale") {
    return { label: "Out of sync", className: "border-warning bg-surface text-warning" };
  }
  if (state.connectionStatus === "connecting") {
    return { label: "Connecting", className: "border-line bg-surface text-fg-muted" };
  }
  if (state.connectionStatus === "reconnecting") {
    return { label: "Reconnecting", className: "border-warning bg-surface text-warning" };
  }
  if (state.pending) {
    return {
      label:
        state.pending.request.kind === "permissionRequested"
          ? "Awaiting approval"
          : "Awaiting input",
      className: "border-warning bg-surface text-warning",
    };
  }
  if (state.activeTurn) {
    const active = state.turns.find((t) => t.turn.turnId === state.activeTurn?.turnId);
    if (active?.status === "submitting") {
      return { label: "Sending", className: "border-line bg-surface text-fg" };
    }
    return { label: "Streaming", className: "border-accent bg-surface text-accent" };
  }
  if (state.notice.kind === "uncertain_delivery") {
    return { label: "Uncertain", className: "border-warning bg-surface text-warning" };
  }
  if (state.notice.kind === "known_failure" || state.notice.kind === "session_failed") {
    return { label: "Failed", className: "border-error bg-surface text-error" };
  }
  if (state.notice.kind === "cancelled") {
    return { label: "Stopped", className: "border-line-subtle bg-surface text-fg-muted" };
  }
  return { label: "Connected", className: "border-positive bg-surface text-positive" };
}

/**
 * Production live conversation pane composing AgentTranscript (#25) and
 * MessageComposer (#26) over a scoped ChatView without any simulator fallback.
 */
export function LiveChatPane({
  view,
  state,
  draft,
  draftSelection,
  onDraftSelectionChange,
  liveControls,
  density = "comfortable",
  chrome = "standalone",
  projectName,
  branchName,
  headerExtra,
  subHeader,
  pickerSlot,
  footerSlot,
  turnAttachments,
  className,
  onDraftChange,
  onQuoteText,
  onSubmit,
  onStop,
  onRetryKnownFailure,
  onDismissNotice,
  onRestoreUncertainDraft,
}: LiveChatPaneProps) {
  const paneRef = useRef<HTMLDivElement | null>(null);
  const composerFocusRef = useRef<HTMLElement | null>(null);
  const sessionKey = toSessionKey(view.scope);
  const phase = mapLiveComposerPhase(state);
  const notice = mapLiveComposerNotice(state);
  const badge = resolveLiveStatusBadge(state);
  const isEmbedded = chrome === "embedded";

  const derivedAttachments = useMemo(() => {
    if (turnAttachments !== undefined) return turnAttachments;
    const map: Record<string, readonly TranscriptAttachment[]> = {};
    for (const turn of state.turns) {
      if (turn.attachments.length === 0) continue;
      map[toTurnKey(turn.turn)] = turn.attachments.map((attId) => ({
        id: attId,
        label: attId,
        kind: "file" as const,
      }));
    }
    return map;
  }, [state.turns, turnAttachments]);

  const rootClassName = cn(
    "@container chat-canvas-surface flex h-full min-h-0 min-w-0 flex-col overflow-hidden text-fg",
    className,
  );

  return (
    <div
      ref={(node) => {
        paneRef.current = node;
        composerFocusRef.current =
          node?.querySelector<HTMLElement>("[data-chat-composer-input]") ?? null;
      }}
      data-chat-pane
      data-chat-mode="live"
      data-chat-chrome={chrome}
      data-chat-host-kind={view.scope.host.kind}
      data-chat-session-key={sessionKey}
      data-chat-connection-status={state.connectionStatus}
      data-chat-phase={phase.kind}
      data-chat-rejected-events={state.rejectedEventCount}
      data-density={density}
      className={rootClassName}
    >
      {isEmbedded ? (
        <span className="sr-only" role="status" data-chat-phase-summary={phase.kind}>
          {formatSessionBadge(view.scope)} — {badge.label}
        </span>
      ) : (
        <header
          className={cn(
            "flex shrink-0 flex-wrap items-center justify-between gap-x-2 gap-y-1.5 border-b border-line-subtle bg-surface @sm:flex-nowrap",
            HEADER_PADDING[density],
          )}
        >
          <div className="flex min-w-0 basis-full items-center gap-2 @sm:basis-0 @sm:flex-1">
            <span className="min-w-0 font-mono text-xs font-semibold text-fg">
              <TruncatedLabel text={formatSessionBadge(view.scope)} />
            </span>
            <span className="hidden shrink-0 rounded-sm border border-line-subtle bg-elevated px-1.5 py-0.5 text-xs font-medium text-fg-muted @sm:inline-flex">
              {formatHostLabel(view.scope.host)}
            </span>
          </div>
          <div className="flex min-w-0 shrink-0 flex-wrap items-center gap-2">
            <span
              data-chat-phase-badge={phase.kind}
              className={cn(
                "shrink-0 rounded-sm border px-1.5 py-0.5 text-xs font-medium",
                badge.className,
              )}
            >
              {badge.label}
            </span>
            {headerExtra}
          </div>
        </header>
      )}

      {subHeader}

      <AgentTranscript
        key={`transcript:${sessionKey}`}
        view={view}
        density={density}
        turnAttachments={derivedAttachments}
        returnFocusRef={composerFocusRef}
        onQuoteText={onQuoteText}
      />

      <MessageComposer
        key={`composer:${sessionKey}`}
        session={view.scope}
        draft={draft}
        draftSelection={draftSelection}
        onDraftSelectionChange={onDraftSelectionChange}
        phase={phase}
        notice={notice}
        density={density}
        projectName={projectName}
        branchName={branchName}
        pickerSlot={pickerSlot}
        footerSlot={footerSlot}
        liveControls={liveControls}
        onDraftChange={onDraftChange}
        onSubmit={onSubmit}
        onStop={onStop}
        onRetryKnownFailure={onRetryKnownFailure}
        onDismissNotice={onDismissNotice}
        onRestoreUncertainDraft={onRestoreUncertainDraft}
      />
    </div>
  );
}
