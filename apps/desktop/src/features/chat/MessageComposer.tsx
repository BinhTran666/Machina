import type { KeyboardEvent, ReactNode } from "react";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { modKeyLabel } from "../../design-system/platform-keys";
import { FieldError } from "../../design-system/primitives";
import "./chat-surfaces.css";
import { ComposerControlsRow } from "./ComposerControlsRow";
import { ComposerFooterBar } from "./ComposerFooterBar";
import { ComposerNoticeBanner } from "./ComposerNoticeBanner";
import type {
  ChatDensity,
  RetrySource,
  SessionPhase,
  SimulatedModelOption,
  SubmissionNotice,
} from "./conversation-types";
import { LiveAttachmentBar, LiveQueueStrip } from "./interaction/ComposerLiveControls";
import type { DraftSelection, MessageComposerLiveControls } from "./interaction/live-session-types";
import { LiveNoticeBanner, StaleResyncBar } from "./interaction/LiveNoticeBanner";
import {
  classifyComposerKeyDown,
  classifyLiveComposerKeyDown,
  isBlankMessage,
} from "./keyboard-submission";
import {
  type ChatSessionRef,
  formatSessionBadge,
  type SessionKey,
  toSessionKey,
} from "./session-identity";

const MAX_TEXTAREA_HEIGHT_PX = 144;
const BLANK_MESSAGE_ERROR = "Enter a message before sending.";
const SHORTCUT_HINT_TEXT =
  "Enter to send, Shift+Enter for a new line, Escape to clear blank-message validation errors.";

const DENSITY_DOCK_CLASS: Record<ChatDensity, string> = {
  compact: "chat-canvas-surface @container shrink-0 pt-2 pb-2",
  comfortable: "chat-canvas-surface @container shrink-0 pt-2 pb-3",
};

const DENSITY_COLUMN_CLASS: Record<ChatDensity, string> = {
  compact: "mx-auto flex w-full max-w-3xl min-w-0 flex-col gap-1.5 px-2.5 @sm:px-4",
  comfortable: "mx-auto flex w-full max-w-3xl min-w-0 flex-col gap-2 px-3 @sm:px-6",
};

type ValidationState = { readonly sessionKey: SessionKey; readonly message: string };

export type MessageComposerProps = {
  readonly session: ChatSessionRef;
  readonly draft: string;
  readonly draftSelection?: DraftSelection | null | undefined;
  readonly onDraftSelectionChange?: ((selection: DraftSelection) => void) | undefined;
  readonly phase: SessionPhase;
  readonly notice: SubmissionNotice;
  readonly density?: ChatDensity | undefined;
  readonly models?: readonly SimulatedModelOption[] | undefined;
  readonly selectedModelId?: string | undefined;
  readonly onSelectModel?: ((modelId: string) => void) | undefined;
  readonly projectName?: string | undefined;
  readonly branchName?: string | undefined;
  readonly simulationDisclosure?: string | undefined;
  readonly pickerSlot?: ReactNode | undefined;
  readonly footerSlot?: ReactNode | undefined;
  readonly liveControls?: MessageComposerLiveControls | undefined;
  readonly onDraftChange: (draft: string) => void;
  readonly onSubmit: () => void;
  readonly onStop: () => void;
  readonly onRetryKnownFailure: (source?: RetrySource | undefined) => void;
  readonly onDismissNotice: () => void;
  readonly onRestoreUncertainDraft: () => void;
};

function isTurnActive(phase: SessionPhase): boolean {
  return (
    phase.kind === "sending" ||
    phase.kind === "streaming" ||
    phase.kind === "waiting_for_permission"
  );
}

/** Floating conversation composer with IME-safe submission, live session controls, and selection restoration. */
export function MessageComposer({
  session,
  draft,
  draftSelection,
  onDraftSelectionChange,
  phase,
  notice,
  density = "comfortable",
  models,
  selectedModelId,
  onSelectModel,
  projectName,
  branchName,
  simulationDisclosure,
  pickerSlot,
  footerSlot,
  liveControls,
  onDraftChange,
  onSubmit,
  onStop,
  onRetryKnownFailure,
  onDismissNotice,
  onRestoreUncertainDraft,
}: MessageComposerProps) {
  const textareaId = useId();
  const errorId = useId();
  const hintId = useId();
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const composingRef = useRef(false);
  const restoredForSessionRef = useRef<SessionKey | null>(null);
  const lastFocusTokenRef = useRef(0);
  const [validation, setValidation] = useState<ValidationState | null>(null);
  const [textareaOverflows, setTextareaOverflows] = useState(false);
  const [attachmentsOpen, setAttachmentsOpen] = useState(false);

  const sessionKey = toSessionKey(session);
  const activeTurn = isTurnActive(phase);
  const hasAttachments = (liveControls?.selectedAttachments.length ?? 0) > 0;
  const hasInput = !isBlankMessage(draft) || hasAttachments;
  const connectionUnavailable =
    liveControls?.connectionStatus === "stale" || liveControls?.connectionStatus === "disconnected";
  const shortcutHintText = connectionUnavailable
    ? "Session unavailable. Resynchronize before sending."
    : liveControls && activeTurn
      ? [
          liveControls.capabilities.queue ? "Enter to queue follow-up" : null,
          liveControls.capabilities.steer ? `${modKeyLabel()}+Enter to steer` : null,
          "Shift+Enter for a new line",
          "Escape to stop",
        ]
          .filter(Boolean)
          .join(", ")
      : SHORTCUT_HINT_TEXT;
  const visibleError =
    validation !== null && validation.sessionKey === sessionKey && !activeTurn && !hasInput
      ? validation.message
      : undefined;

  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, MAX_TEXTAREA_HEIGHT_PX)}px`;
    setTextareaOverflows(el.scrollHeight > MAX_TEXTAREA_HEIGHT_PX + 1);
  }, [draft]);

  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el || composingRef.current || restoredForSessionRef.current === sessionKey) return;
    restoredForSessionRef.current = sessionKey;
    if (!draftSelection) return;
    const start = Math.min(Math.max(0, draftSelection.start), el.value.length);
    const end = Math.min(Math.max(start, draftSelection.end), el.value.length);
    el.setSelectionRange(start, end, draftSelection.direction);
  }, [sessionKey, draftSelection]);

  useEffect(() => {
    const token = liveControls?.focusReturnToken ?? 0;
    if (token <= 0 || token === lastFocusTokenRef.current) return;
    lastFocusTokenRef.current = token;
    const el = textareaRef.current;
    if (!el) return;
    el.focus();
    if (draftSelection && !composingRef.current) {
      const start = Math.min(Math.max(0, draftSelection.start), el.value.length);
      const end = Math.min(Math.max(start, draftSelection.end), el.value.length);
      el.setSelectionRange(start, end, draftSelection.direction);
    }
  }, [liveControls?.focusReturnToken, draftSelection]);

  function reportSelection(el: HTMLTextAreaElement) {
    if (composingRef.current || !onDraftSelectionChange) return;
    onDraftSelectionChange({
      start: el.selectionStart,
      end: el.selectionEnd,
      direction: el.selectionDirection,
    });
  }

  function attemptSubmit() {
    if (activeTurn || connectionUnavailable) return;
    if (!hasInput) {
      setValidation({ sessionKey, message: BLANK_MESSAGE_ERROR });
      textareaRef.current?.focus();
      return;
    }
    setValidation(null);
    onSubmit();
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    const imeActive =
      composingRef.current || event.nativeEvent.isComposing || event.keyCode === 229;
    const keyInput = {
      key: event.key,
      shiftKey: event.shiftKey,
      altKey: event.altKey,
      ctrlKey: event.ctrlKey,
      metaKey: event.metaKey,
      isComposing: composingRef.current,
      nativeIsComposing: event.nativeEvent.isComposing,
      keyCode: event.keyCode,
    };
    if (liveControls) {
      const liveAction = classifyLiveComposerKeyDown(keyInput, {
        activeTurn,
        canQueue: liveControls.capabilities.queue,
        canSteer: liveControls.capabilities.steer,
        hasError: Boolean(visibleError),
      });
      if (liveAction === "clear_error") setValidation(null);
      else if (liveAction === "stop") {
        event.preventDefault();
        if (!connectionUnavailable && !liveControls.stopPending) onStop();
      } else if (liveAction === "submit") {
        event.preventDefault();
        attemptSubmit();
      } else if (liveAction === "queue") {
        event.preventDefault();
        if (hasInput && !connectionUnavailable) liveControls.onQueueFollowUp();
      } else if (liveAction === "steer") {
        event.preventDefault();
        if (hasInput && !connectionUnavailable) liveControls.onSteerTurn();
      }
      return;
    }
    if (!imeActive && event.key === "Escape" && visibleError) {
      setValidation(null);
      return;
    }
    if (classifyComposerKeyDown(keyInput) === "submit") {
      event.preventDefault();
      attemptSubmit();
    }
  }

  const liveNotice =
    liveControls &&
    liveControls.notice.kind !== "none" &&
    liveControls.notice.kind !== "known_failure" &&
    liveControls.notice.kind !== "uncertain_delivery"
      ? liveControls.notice
      : null;
  const showStaleRecoveryBar =
    liveControls !== undefined &&
    liveControls.connectionStatus === "stale" &&
    liveControls.onResync !== undefined &&
    liveControls.canResync !== false &&
    liveNotice?.kind !== "stale";

  return (
    <section
      aria-label="Message composer"
      data-chat-composer
      className={DENSITY_DOCK_CLASS[density]}
    >
      <div className={DENSITY_COLUMN_CLASS[density]}>
        {notice.kind !== "none" && (
          <ComposerNoticeBanner
            notice={notice}
            draft={draft}
            isSending={phase.kind === "sending"}
            onRetryKnownFailure={onRetryKnownFailure}
            onDismissNotice={onDismissNotice}
            onRestoreUncertainDraft={onRestoreUncertainDraft}
          />
        )}
        {liveNotice && liveControls && (
          <LiveNoticeBanner
            notice={liveNotice}
            onResync={liveControls.onResync}
            onDismissNotice={onDismissNotice}
          />
        )}
        {showStaleRecoveryBar && liveControls.onResync && (
          <StaleResyncBar onResync={liveControls.onResync} />
        )}
        {liveControls && (
          <LiveQueueStrip
            items={liveControls.queuedFollowUps}
            paused={liveControls.queuePaused}
            pauseReason={liveControls.queuePauseReason}
            disabled={connectionUnavailable}
            onResume={liveControls.onResumeQueue}
            onRemove={liveControls.onRemoveQueuedFollowUp}
            onRestore={liveControls.onRestoreQueuedFollowUp}
          />
        )}
        <div className="min-w-0">
          <div className="chat-composer-card flex min-w-0 flex-col focus-within:ring-2 focus-within:ring-focus-ring">
            <label htmlFor={textareaId} className="sr-only">
              Message for {formatSessionBadge(session)}
            </label>
            <p id={hintId} className="sr-only">
              {shortcutHintText}
            </p>
            {liveControls && (
              <LiveAttachmentBar
                enabled={liveControls.capabilities.attachments}
                open={attachmentsOpen}
                options={liveControls.availableAttachments}
                selected={liveControls.selectedAttachments}
                onToggle={liveControls.onToggleAttachment}
              />
            )}
            <div className="relative">
              <textarea
                id={textareaId}
                ref={textareaRef}
                data-chat-composer-input
                value={draft}
                rows={1}
                placeholder={
                  liveControls
                    ? activeTurn
                      ? "Queue or steer follow-up…"
                      : "Message agent…"
                    : activeTurn
                      ? "Draft your next message…"
                      : "Ask the simulated agent…"
                }
                aria-invalid={visibleError ? true : undefined}
                aria-describedby={visibleError ? `${errorId} ${hintId}` : hintId}
                onChange={(event) => {
                  onDraftChange(event.target.value);
                  reportSelection(event.target);
                  if (!isBlankMessage(event.target.value)) setValidation(null);
                }}
                onSelect={(e) => reportSelection(e.currentTarget)}
                onKeyUp={(e) => reportSelection(e.currentTarget)}
                onMouseUp={(e) => reportSelection(e.currentTarget)}
                onBlur={(e) => reportSelection(e.currentTarget)}
                onKeyDown={handleKeyDown}
                onCompositionStart={() => {
                  composingRef.current = true;
                }}
                onCompositionEnd={(e) => {
                  composingRef.current = false;
                  reportSelection(e.currentTarget);
                }}
                className="max-h-36 w-full resize-none overflow-y-auto bg-transparent px-4 pt-3 pb-2 text-sm text-fg placeholder:text-fg-muted outline-none [scrollbar-width:thin]"
              />
              {textareaOverflows ? (
                <div
                  aria-hidden
                  className="chat-composer-fade pointer-events-none absolute inset-x-3 bottom-0 h-8"
                />
              ) : null}
            </div>
            <ComposerControlsRow
              phase={phase}
              notice={notice}
              activeTurn={activeTurn}
              hasInput={hasInput}
              models={models}
              selectedModelId={selectedModelId}
              onSelectModel={onSelectModel}
              pickerSlot={pickerSlot}
              liveControls={liveControls}
              attachmentsOpen={attachmentsOpen}
              onToggleAttachmentsOpen={() => setAttachmentsOpen((prev) => !prev)}
              onSubmit={attemptSubmit}
              onStop={onStop}
            />
          </div>
          <FieldError id={errorId} message={visibleError} />
        </div>
        <ComposerFooterBar
          projectName={projectName}
          branchName={branchName}
          hostLabel={liveControls?.hostLabel}
          providerLabel={liveControls?.providerLabel}
          connectionLabel={liveControls?.connectionLabel}
          shortcutHint={liveControls?.shortcutHint}
          simulationDisclosure={simulationDisclosure}
          footerSlot={footerSlot}
        />
      </div>
    </section>
  );
}
