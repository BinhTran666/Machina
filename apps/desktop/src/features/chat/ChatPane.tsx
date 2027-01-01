import "./chat-surfaces.css";
import type { ReactNode } from "react";
import { cn } from "../../design-system/cn";
import { TruncatedLabel } from "../../design-system/primitives";
import type {
  ChatDensity,
  ChatPaneChrome,
  ConversationSessionState,
  PermissionDecision,
  RetrySource,
  SessionPhase,
  SimulatedModelOption,
} from "./conversation-types";
import { LiveChatPane, type LiveChatPaneProps } from "./LiveChatPane";
import { MessageComposer } from "./MessageComposer";
import { MessageTranscript } from "./MessageTranscript";
import { PermissionPromptCard } from "./PermissionPromptCard";
import { type ChatSessionRef, formatSessionBadge, toSessionKey } from "./session-identity";

export type { LiveChatPaneProps };

export type SimulatedChatPaneProps = {
  readonly mode?: "simulated" | undefined;
  readonly session: ChatSessionRef;
  readonly state: ConversationSessionState;
  readonly density?: ChatDensity | undefined;
  readonly chrome?: ChatPaneChrome | undefined;
  readonly demoLabel?: string | undefined;
  readonly models?: readonly SimulatedModelOption[] | undefined;
  readonly selectedModelId?: string | undefined;
  readonly onSelectModel?: ((modelId: string) => void) | undefined;
  readonly projectName?: string | undefined;
  readonly branchName?: string | undefined;
  readonly headerExtra?: ReactNode | undefined;
  readonly subHeader?: ReactNode | undefined;
  readonly className?: string | undefined;
  readonly onDraftChange: (draft: string) => void;
  readonly onQuoteText?: ((text: string) => void) | undefined;
  readonly onSubmit: () => void;
  readonly onStop: () => void;
  readonly onRetryKnownFailure: (source?: RetrySource | undefined) => void;
  readonly onDismissNotice: () => void;
  readonly onRestoreUncertainDraft: () => void;
  readonly onDecidePermission: (requestId: string, decision: PermissionDecision) => void;
};

export type ChatPaneProps = SimulatedChatPaneProps | LiveChatPaneProps;

type PhaseBadgeStyle = {
  readonly label: string;
  readonly className: string;
};

const PHASE_BADGES: Record<SessionPhase["kind"], PhaseBadgeStyle> = {
  idle: {
    label: "Idle",
    className: "border-line-subtle bg-surface text-fg-muted",
  },
  sending: {
    label: "Sending",
    className: "border-line bg-surface text-fg",
  },
  streaming: {
    label: "Streaming",
    className: "border-accent bg-surface text-accent",
  },
  waiting_for_permission: {
    label: "Awaiting approval",
    className: "border-warning bg-surface text-warning",
  },
  cancelled: {
    label: "Stopped",
    className: "border-line-subtle bg-surface text-fg-muted",
  },
  completed: {
    label: "Completed",
    className: "border-positive bg-surface text-positive",
  },
  failed: {
    label: "Failed",
    className: "border-error bg-surface text-error",
  },
  uncertain_delivery: {
    label: "Uncertain",
    className: "border-warning bg-surface text-warning",
  },
};

const HEADER_PADDING: Record<ChatDensity, string> = {
  compact: "px-2.5 py-1.5",
  comfortable: "px-3 py-2",
};

const PROMPT_DOCK_PADDING: Record<ChatDensity, string> = {
  compact: "px-2.5 pb-2 @sm:px-4",
  comfortable: "px-3 pb-2 @sm:px-6",
};

/** Controlled conversation pane composing transcript, permission dock, and message composer. */
export function ChatPane(props: ChatPaneProps) {
  if (props.mode === "live") {
    return <LiveChatPane {...props} />;
  }
  const {
    session,
    state,
    density = "comfortable",
    chrome = "standalone",
    demoLabel,
    models,
    selectedModelId,
    onSelectModel,
    projectName,
    branchName,
    headerExtra,
    subHeader,
    className,
    onDraftChange,
    onQuoteText,
    onSubmit,
    onStop,
    onRetryKnownFailure,
    onDismissNotice,
    onRestoreUncertainDraft,
    onDecidePermission,
  } = props;
  const sessionKey = toSessionKey(session);
  const badge = PHASE_BADGES[state.phase.kind];
  const isEmbedded = chrome === "embedded";
  const rootClassName = cn(
    "@container chat-canvas-surface flex h-full min-h-0 min-w-0 flex-col overflow-hidden text-fg",
    className,
  );

  return (
    <div
      data-chat-pane
      data-chat-chrome={chrome}
      data-chat-session-key={sessionKey}
      data-chat-phase={state.phase.kind}
      data-density={density}
      className={rootClassName}
    >
      {isEmbedded ? (
        <span className="sr-only" role="status" data-chat-phase-summary={state.phase.kind}>
          {formatSessionBadge(session)} — {badge.label}
          {demoLabel ? ` (${demoLabel})` : ""}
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
              <TruncatedLabel text={formatSessionBadge(session)} />
            </span>
            {demoLabel && (
              <span className="hidden shrink-0 rounded-sm border border-line-subtle bg-elevated px-1.5 py-0.5 text-xs font-medium text-fg-muted @sm:inline-flex">
                {demoLabel}
              </span>
            )}
          </div>
          <div className="flex min-w-0 shrink-0 flex-wrap items-center gap-2">
            {demoLabel && (
              <span className="shrink-0 rounded-sm border border-line-subtle bg-elevated px-1.5 py-0.5 text-xs font-medium text-fg-muted @sm:hidden">
                {demoLabel}
              </span>
            )}
            <span
              data-chat-phase-badge={state.phase.kind}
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

      <MessageTranscript
        key={`transcript:${sessionKey}`}
        session={session}
        entries={state.entries}
        phase={state.phase}
        density={density}
        onSelectStarterPrompt={onDraftChange}
        onQuoteText={onQuoteText}
      />

      {state.pendingPermission && (
        <div
          className={cn(
            "chat-canvas-surface flex max-h-[52%] shrink-0 flex-col pt-2",
            PROMPT_DOCK_PADDING[density],
          )}
        >
          <div className="mx-auto flex min-h-0 w-full max-w-3xl flex-1 flex-col">
            <PermissionPromptCard
              key={state.pendingPermission.requestId}
              request={state.pendingPermission}
              density={density}
              onDecide={onDecidePermission}
            />
          </div>
        </div>
      )}

      <MessageComposer
        key={`composer:${sessionKey}`}
        session={session}
        draft={state.draft}
        phase={state.phase}
        notice={state.notice}
        density={density}
        models={models}
        selectedModelId={selectedModelId}
        onSelectModel={onSelectModel}
        projectName={projectName}
        branchName={branchName}
        simulationDisclosure={isEmbedded ? demoLabel : undefined}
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
