import { AlertCircle, AlertTriangle, Check, Copy } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { Button } from "../../design-system/primitives";
import type { RetrySource, SubmissionNotice } from "./conversation-types";
import { isBlankMessage } from "./keyboard-submission";

const COPY_RESET_DELAY_MS = 2000;

export type ComposerNoticeBannerProps = {
  readonly notice: Exclude<SubmissionNotice, { readonly kind: "none" }>;
  readonly draft: string;
  readonly isSending: boolean;
  readonly onRetryKnownFailure: (source?: RetrySource | undefined) => void;
  readonly onDismissNotice: () => void;
  readonly onRestoreUncertainDraft: () => void;
};

type CopyStatus = "idle" | "copied" | "failed";

function CopyUncertainButton({ text }: { readonly text: string }) {
  const [status, setStatus] = useState<CopyStatus>("idle");
  const resetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (resetTimerRef.current !== null) {
        clearTimeout(resetTimerRef.current);
      }
    };
  }, []);

  function scheduleReset() {
    if (resetTimerRef.current !== null) {
      clearTimeout(resetTimerRef.current);
    }
    resetTimerRef.current = setTimeout(() => {
      resetTimerRef.current = null;
      setStatus("idle");
    }, COPY_RESET_DELAY_MS);
  }

  function handleCopy() {
    if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
      setStatus("failed");
      scheduleReset();
      return;
    }
    void navigator.clipboard.writeText(text).then(
      () => {
        setStatus("copied");
        scheduleReset();
      },
      () => {
        setStatus("failed");
        scheduleReset();
      },
    );
  }

  const label = status === "copied" ? "Copied" : status === "failed" ? "Copy failed" : "Copy text";

  return (
    <Button
      variant="outline"
      size="sm"
      data-chat-copy-uncertain
      aria-live="polite"
      onClick={handleCopy}
    >
      {status === "copied" ? <Check aria-hidden /> : <Copy aria-hidden />}
      {label}
    </Button>
  );
}

/** Recovery banner displayed above the composer for failed or uncertain sends. */
export function ComposerNoticeBanner({
  notice,
  draft,
  isSending,
  onRetryKnownFailure,
  onDismissNotice,
  onRestoreUncertainDraft,
}: ComposerNoticeBannerProps) {
  const hintId = useId();

  if (notice.kind === "known_failure") {
    const draftChanged = draft !== notice.messageText;
    const draftBlank = isBlankMessage(draft);
    const showEditedPreview = draftChanged && !draftBlank;
    const previewLabel = showEditedPreview
      ? "Outgoing edited draft"
      : draftChanged
        ? "Original message"
        : "Message to send";
    const previewText = showEditedPreview ? draft : notice.messageText;

    return (
      <div
        role="alert"
        data-chat-notice="known_failure"
        className="rounded-lg border border-error bg-elevated px-3 py-2.5 text-xs text-fg"
      >
        <div className="flex items-start gap-2">
          <AlertCircle aria-hidden className="mt-0.5 size-3.5 shrink-0 text-error" />
          <div className="min-w-0 flex-1">
            <p className="font-medium text-fg">Send failed before delivery</p>
            <p className="mt-1 break-words text-fg-muted">{notice.reason}</p>
            <p className="mt-1.5 font-medium text-fg-muted">{previewLabel}</p>
            <blockquote className="chat-canvas-surface mt-1 max-h-16 overflow-y-auto whitespace-pre-wrap break-words rounded-md border border-line-subtle px-2.5 py-1.5 text-xs text-fg [scrollbar-width:thin]">
              {previewText}
            </blockquote>
            {draftChanged && !draftBlank ? (
              <p id={hintId} className="mt-1.5 text-fg-muted">
                Retrying original keeps your edited draft.
              </p>
            ) : null}
          </div>
        </div>
        <div className="mt-2.5 flex flex-wrap items-center gap-2">
          {!draftChanged && (
            <Button
              variant="default"
              size="sm"
              data-chat-retry-send
              disabled={isSending}
              onClick={() => onRetryKnownFailure("current_draft")}
            >
              Retry send
            </Button>
          )}
          {draftChanged && !draftBlank && (
            <>
              <Button
                variant="default"
                size="sm"
                data-chat-retry-send
                disabled={isSending}
                onClick={() => onRetryKnownFailure("current_draft")}
              >
                Retry edited draft
              </Button>
              <Button
                variant="secondary"
                size="sm"
                data-chat-retry-original
                disabled={isSending}
                aria-describedby={hintId}
                onClick={() => onRetryKnownFailure("original")}
              >
                Retry original instead
              </Button>
            </>
          )}
          {draftChanged && draftBlank && (
            <>
              <Button
                variant="default"
                size="sm"
                data-chat-retry-send
                disabled
                aria-describedby={hintId}
                onClick={() => onRetryKnownFailure("current_draft")}
              >
                Retry edited draft
              </Button>
              <Button
                variant="secondary"
                size="sm"
                data-chat-retry-original
                disabled={isSending}
                onClick={() => onRetryKnownFailure("original")}
              >
                Retry original message
              </Button>
              <span id={hintId} className="text-fg-muted">
                Draft is empty
              </span>
            </>
          )}
          <Button variant="ghost" size="sm" onClick={onDismissNotice}>
            Dismiss
          </Button>
        </div>
      </div>
    );
  }

  const hasNewerDraft = !isBlankMessage(draft);

  return (
    <div
      role="alert"
      data-chat-notice="uncertain_delivery"
      className="rounded-lg border border-warning bg-elevated px-3 py-2.5 text-xs text-fg"
    >
      <div className="flex items-start gap-2">
        <AlertTriangle aria-hidden className="mt-0.5 size-3.5 shrink-0 text-warning" />
        <div className="min-w-0 flex-1">
          <p className="font-medium text-fg">Delivery outcome uncertain</p>
          <p className="mt-1 break-words text-fg-muted">{notice.reason}</p>
          <p className="mt-1 text-fg-muted">
            This message was not resent automatically to avoid duplicates.
          </p>
          <blockquote className="chat-canvas-surface mt-1.5 max-h-16 overflow-y-auto whitespace-pre-wrap break-words rounded-md border border-line-subtle px-2.5 py-1.5 text-xs text-fg [scrollbar-width:thin]">
            {notice.messageText}
          </blockquote>
          {hasNewerDraft && (
            <p className="mt-1.5 text-fg-muted">Your newer draft will be preserved.</p>
          )}
        </div>
      </div>
      <div className="mt-2.5 flex flex-wrap items-center gap-2">
        <Button
          variant="secondary"
          size="sm"
          data-chat-restore-draft
          onClick={onRestoreUncertainDraft}
        >
          {hasNewerDraft ? "Append uncertain text" : "Restore to draft"}
        </Button>
        <CopyUncertainButton key={notice.uncertainTurnId} text={notice.messageText} />
        <Button variant="ghost" size="sm" onClick={onDismissNotice}>
          Dismiss
        </Button>
      </div>
    </div>
  );
}
