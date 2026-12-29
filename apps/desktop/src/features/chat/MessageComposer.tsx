import { ArrowUp, ChevronDown, Mic, Plus, Shield, Square } from "lucide-react";
import type { ChangeEvent, KeyboardEvent } from "react";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { Button, DelayedLoadingStatus, FieldError } from "../../design-system/primitives";
import "./chat-surfaces.css";
import { ComposerFooterBar } from "./ComposerFooterBar";
import { ComposerNoticeBanner } from "./ComposerNoticeBanner";
import type {
  ChatDensity,
  RetrySource,
  SessionPhase,
  SimulatedModelOption,
  SubmissionNotice,
} from "./conversation-types";
import { classifyComposerKeyDown, isBlankMessage } from "./keyboard-submission";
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

const SEND_BUTTON_PRIMARY_CLASS =
  "inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full bg-accent text-accent-fg transition-[opacity,scale] duration-[var(--duration-press)] ease-out active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100 outline-none hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-offset-2 focus-visible:ring-offset-canvas";

const SEND_BUTTON_DEMOTED_CLASS =
  "inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full border border-line bg-secondary text-secondary-fg transition-[color,background-color,border-color,scale] duration-[var(--duration-press)] ease-out active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100 outline-none hover:bg-elevated focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-offset-2 focus-visible:ring-offset-canvas";

type ValidationState = {
  readonly sessionKey: SessionKey;
  readonly message: string;
};

export type MessageComposerProps = {
  readonly session: ChatSessionRef;
  readonly draft: string;
  readonly phase: SessionPhase;
  readonly notice: SubmissionNotice;
  readonly density?: ChatDensity | undefined;
  readonly models?: readonly SimulatedModelOption[] | undefined;
  readonly selectedModelId?: string | undefined;
  readonly onSelectModel?: ((modelId: string) => void) | undefined;
  readonly projectName?: string | undefined;
  readonly branchName?: string | undefined;
  readonly simulationDisclosure?: string | undefined;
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

function ComposerTurnStatus({ phase }: { readonly phase: SessionPhase }) {
  if (phase.kind === "sending") {
    return <DelayedLoadingStatus active label="Sending…" delayMs={200} />;
  }
  if (phase.kind === "streaming") {
    return <DelayedLoadingStatus active label="Streaming…" delayMs={200} />;
  }
  if (phase.kind === "waiting_for_permission") {
    return <span className="truncate text-xs text-warning">Waiting for permission</span>;
  }
  return null;
}

function ContextUsageRing() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden className="shrink-0 text-fg-muted">
      <circle
        cx="8"
        cy="8"
        r="6"
        fill="none"
        stroke="currentColor"
        strokeOpacity="0.3"
        strokeWidth="1.75"
      />
      <circle
        cx="8"
        cy="8"
        r="6"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeDasharray="11 38"
        transform="rotate(-90 8 8)"
      />
    </svg>
  );
}

/** Floating conversation composer with IME-safe submission, recovery notices, and inline validation. */
export function MessageComposer({
  session,
  draft,
  phase,
  notice,
  density = "comfortable",
  models,
  selectedModelId,
  onSelectModel,
  projectName,
  branchName,
  simulationDisclosure,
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
  const [validation, setValidation] = useState<ValidationState | null>(null);
  const [textareaOverflows, setTextareaOverflows] = useState(false);

  const sessionKey = toSessionKey(session);
  const activeTurn = isTurnActive(phase);
  const visibleError =
    validation !== null &&
    validation.sessionKey === sessionKey &&
    !activeTurn &&
    isBlankMessage(draft)
      ? validation.message
      : undefined;
  const showModelSelector =
    models !== undefined && models.length > 0 && onSelectModel !== undefined;
  const resolvedModelId = selectedModelId ?? models?.[0]?.id ?? "";
  const activeModel = models?.find((model) => model.id === resolvedModelId) ?? models?.[0];

  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, MAX_TEXTAREA_HEIGHT_PX)}px`;
    setTextareaOverflows(el.scrollHeight > MAX_TEXTAREA_HEIGHT_PX + 1);
  }, [draft]);

  function attemptSubmit() {
    if (activeTurn) return;
    if (isBlankMessage(draft)) {
      setValidation({ sessionKey, message: BLANK_MESSAGE_ERROR });
      textareaRef.current?.focus();
      return;
    }
    setValidation(null);
    onSubmit();
  }

  function handleChange(event: ChangeEvent<HTMLTextAreaElement>) {
    const next = event.target.value;
    onDraftChange(next);
    if (!isBlankMessage(next)) {
      setValidation(null);
    }
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    const imeActive =
      composingRef.current || event.nativeEvent.isComposing || event.keyCode === 229;
    if (!imeActive && event.key === "Escape" && visibleError) {
      setValidation(null);
      return;
    }
    const action = classifyComposerKeyDown({
      key: event.key,
      shiftKey: event.shiftKey,
      altKey: event.altKey,
      ctrlKey: event.ctrlKey,
      metaKey: event.metaKey,
      isComposing: composingRef.current,
      nativeIsComposing: event.nativeEvent.isComposing,
      keyCode: event.keyCode,
    });
    if (action === "submit") {
      event.preventDefault();
      attemptSubmit();
    }
  }

  function handleCompositionStart() {
    composingRef.current = true;
  }

  function handleCompositionEnd() {
    composingRef.current = false;
  }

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
        <div className="min-w-0">
          <div className="chat-composer-card flex min-w-0 flex-col focus-within:ring-2 focus-within:ring-focus-ring">
            <label htmlFor={textareaId} className="sr-only">
              Message for {formatSessionBadge(session)}
            </label>
            <p id={hintId} className="sr-only">
              {SHORTCUT_HINT_TEXT}
            </p>
            <div className="relative">
              <textarea
                id={textareaId}
                ref={textareaRef}
                data-chat-composer-input
                value={draft}
                rows={1}
                placeholder={activeTurn ? "Draft your next message…" : "Ask the simulated agent…"}
                aria-invalid={visibleError ? true : undefined}
                aria-describedby={visibleError ? `${errorId} ${hintId}` : hintId}
                onChange={handleChange}
                onKeyDown={handleKeyDown}
                onCompositionStart={handleCompositionStart}
                onCompositionEnd={handleCompositionEnd}
                className="max-h-36 w-full resize-none overflow-y-auto bg-transparent px-4 pt-3 pb-2 text-sm text-fg placeholder:text-fg-muted outline-none [scrollbar-width:thin]"
              />
              {textareaOverflows ? (
                <div
                  aria-hidden
                  className="chat-composer-fade pointer-events-none absolute inset-x-3 bottom-0 h-8"
                />
              ) : null}
            </div>
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 px-2.5 pt-1 pb-2.5">
              <div className="flex max-w-full min-w-fit flex-wrap items-center gap-1">
                <div className="flex shrink-0 flex-nowrap items-center gap-0.5">
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    disabled
                    aria-label="Add attachment (not supported in demo)"
                    title="Attachments are unavailable in the local demo"
                  >
                    <Plus aria-hidden className="size-4" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    disabled
                    aria-label="Permission policy (simulated)"
                    title="Permissions are simulated per request in this demo"
                  >
                    <Shield aria-hidden className="size-4" />
                  </Button>
                </div>
                <div className="min-w-0 px-1">
                  <ComposerTurnStatus phase={phase} />
                </div>
              </div>
              <div className="ml-auto flex min-w-0 max-w-full flex-wrap items-center justify-end gap-1.5">
                {showModelSelector && activeModel && (
                  <div className="relative inline-flex max-w-[160px] items-center gap-1 rounded-md px-1.5 py-1 text-xs text-fg-muted hover:text-fg focus-within:ring-2 focus-within:ring-focus-ring">
                    <span className="truncate">
                      {activeModel.label} · {activeModel.effortLabel}
                    </span>
                    <ChevronDown aria-hidden className="size-3.5 shrink-0" />
                    <select
                      data-chat-model-select
                      aria-label="Simulated model"
                      value={resolvedModelId}
                      onChange={(event) => onSelectModel(event.target.value)}
                      className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
                    >
                      {models.map((model) => (
                        <option key={model.id} value={model.id} className="bg-elevated text-fg">
                          {model.label} · {model.effortLabel}
                        </option>
                      ))}
                    </select>
                  </div>
                )}
                <ContextUsageRing />
                <Button
                  variant="ghost"
                  size="icon-sm"
                  disabled
                  aria-label="Voice input (not supported in demo)"
                  title="Voice input is unavailable in the local demo"
                >
                  <Mic aria-hidden className="size-4" />
                </Button>
                {activeTurn ? (
                  <Button
                    variant="outline"
                    size="sm"
                    data-chat-stop
                    aria-label="Stop response"
                    onClick={onStop}
                  >
                    <Square aria-hidden />
                    Stop
                  </Button>
                ) : (
                  <button
                    type="button"
                    data-chat-send
                    aria-label="Send message"
                    onClick={attemptSubmit}
                    className={
                      notice.kind === "known_failure"
                        ? SEND_BUTTON_DEMOTED_CLASS
                        : SEND_BUTTON_PRIMARY_CLASS
                    }
                  >
                    <ArrowUp aria-hidden className="size-4" />
                  </button>
                )}
              </div>
            </div>
          </div>
          <FieldError id={errorId} message={visibleError} />
        </div>
        <ComposerFooterBar
          projectName={projectName}
          branchName={branchName}
          simulationDisclosure={simulationDisclosure}
        />
      </div>
    </section>
  );
}
