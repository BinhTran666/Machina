import { AlertCircle, ArrowUp, Check, Copy, MessageSquareQuote } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { Capabilities, Delivery, StopReason } from "../../../bindings/bindings";
import { cn } from "../../../design-system/cn";
import { LoadingSpinner } from "../../../design-system/primitives";
import type { ChatDensity } from "../conversation-types";
import { FormattedMessageContent } from "../FormattedMessageContent";
import { DiffBlockCard, DiffFileTotalsBar } from "./DiffBlockCard";
import { LiveToolCard } from "./LiveToolCard";
import {
  formatSessionErrorMessage,
  type ProjectedTurn,
  type ProjectedTurnStatus,
} from "./transcript-projection";
import "./transcript-surfaces.css";
import {
  TurnAttachmentsStrip,
  TurnChildWorkCard,
  TurnContextMeter,
  TurnPlanCard,
  TurnReceiptRow,
  UnknownUpdateNotice,
} from "./TurnMetadataCards";

type BadgeMeta = { readonly label: string; readonly className: string };

const COPY_RESET_MS = 1500;

const ACTION_BUTTON_CLASS =
  "inline-flex size-6 cursor-pointer items-center justify-center rounded-sm bg-transparent text-fg-muted transition-[color,background-color,scale] duration-[var(--duration-press)] ease-out active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100 outline-none hover:bg-elevated hover:text-fg focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-inset disabled:pointer-events-none disabled:opacity-50";

const STATUS_BADGES: Readonly<Record<ProjectedTurnStatus, BadgeMeta>> = {
  streaming: { label: "Streaming", className: "border-accent bg-surface text-accent" },
  waiting: { label: "Awaiting response", className: "border-warning bg-surface text-warning" },
  completed: { label: "Completed", className: "border-line-subtle bg-surface text-positive" },
  cancelled: { label: "Cancelled", className: "border-line-subtle bg-elevated text-fg-muted" },
  failed: { label: "Failed", className: "border-error bg-surface text-error" },
};

const STOP_REASON_BADGES: Readonly<Partial<Record<StopReason, BadgeMeta>>> = {
  cancelled: { label: "Cancelled", className: "border-line-subtle bg-elevated text-fg-muted" },
  maxTokens: { label: "Token limit", className: "border-warning bg-surface text-warning" },
  maxTurnRequests: {
    label: "Request limit",
    className: "border-warning bg-surface text-warning",
  },
  refusal: { label: "Refused", className: "border-warning bg-surface text-warning" },
  error: { label: "Error", className: "border-error bg-surface text-error" },
};

const DELIVERY_BADGES: Readonly<Partial<Record<Delivery, BadgeMeta>>> = {
  queued: { label: "Queued", className: "border-line-subtle bg-elevated text-fg-muted" },
  notSent: { label: "Not sent", className: "border-error bg-surface text-error" },
  unconfirmed: {
    label: "Delivery unconfirmed",
    className: "border-warning bg-surface text-warning",
  },
};

function TurnActions({
  plainText,
  turnId,
  onQuoteText,
  onScrollToTurn,
}: {
  readonly plainText: string;
  readonly turnId: string;
  readonly onQuoteText?: ((text: string) => void) | undefined;
  readonly onScrollToTurn?: ((turnId: string) => void) | undefined;
}) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  const hasText = plainText.length > 0;

  const handleCopy = () => {
    if (!hasText) return;
    const clipboard = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
    if (!clipboard || typeof clipboard.writeText !== "function") return;
    const markCopied = () => {
      if (!mountedRef.current) return;
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      setCopied(true);
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        if (mountedRef.current) setCopied(false);
      }, COPY_RESET_MS);
    };
    try {
      void Promise.resolve(clipboard.writeText(plainText))
        .then(markCopied)
        .catch(() => {
          // reason: denied clipboard access leaves Copy available for another attempt.
        });
    } catch {
      // reason: restricted contexts can also throw before returning a promise.
    }
  };

  return (
    <div className="flex flex-wrap items-center gap-1 pt-0.5 text-fg-muted">
      <button
        type="button"
        aria-label="Copy response"
        title={copied ? "Copied" : "Copy response"}
        disabled={!hasText}
        onClick={handleCopy}
        className={ACTION_BUTTON_CLASS}
      >
        {copied ? (
          <Check aria-hidden className="size-3.5 text-positive" />
        ) : (
          <Copy aria-hidden className="size-3.5" />
        )}
      </button>
      {copied ? (
        <span aria-live="polite" className="sr-only">
          Copied
        </span>
      ) : null}
      <button
        type="button"
        aria-label="Quote response in draft"
        title={onQuoteText && hasText ? "Quote response in draft" : "Quote unavailable"}
        disabled={!onQuoteText || !hasText}
        onClick={() => onQuoteText?.(plainText)}
        className={ACTION_BUTTON_CLASS}
      >
        <MessageSquareQuote aria-hidden className="size-3.5" />
      </button>
      <button
        type="button"
        aria-label="Scroll to prompt"
        title="Scroll to prompt"
        disabled={!onScrollToTurn}
        onClick={() => onScrollToTurn?.(turnId)}
        className={ACTION_BUTTON_CLASS}
      >
        <ArrowUp aria-hidden className="size-3.5" />
      </button>
    </div>
  );
}

export type LiveTurnRowProps = {
  readonly turn: ProjectedTurn;
  readonly capabilities: Capabilities;
  readonly density: ChatDensity;
  readonly onQuoteText?: ((text: string) => void) | undefined;
  readonly onScrollToTurn?: ((turnId: string) => void) | undefined;
};

export function LiveTurnRow({
  turn,
  capabilities,
  density,
  onQuoteText,
  onScrollToTurn,
}: LiveTurnRowProps) {
  const userPad = density === "compact" ? "px-3 py-2" : "px-4 py-2.5";
  const assistantGap = density === "compact" ? "gap-2" : "gap-3";
  const statusBadge = STATUS_BADGES[turn.status];
  const stopBadge = turn.stopReason ? STOP_REASON_BADGES[turn.stopReason] : undefined;
  const deliveryBadge = turn.delivery ? DELIVERY_BADGES[turn.delivery] : undefined;
  const isQuietCompleted =
    turn.status === "completed" && (turn.stopReason === null || turn.stopReason === "endTurn");
  const plainText = turn.items
    .flatMap((item) => (item.kind === "text" ? [item.text] : []))
    .join("\n\n");
  const showUserBubble =
    turn.prompt.length > 0 || (capabilities.attachments && turn.attachments.length > 0);
  const showActions = plainText.length > 0 || turn.status !== "streaming";

  return (
    <div
      data-transcript-turn-group={turn.turn.turnId}
      data-transcript-submission-id={turn.turn.submissionId}
      className={cn("flex min-w-0 flex-col", assistantGap)}
    >
      {showUserBubble ? (
        <article
          data-transcript-entry-kind="user_message"
          data-transcript-turn-id={turn.turn.turnId}
          className={cn(
            "transcript-user-bubble ml-auto flex min-w-0 max-w-[85%] flex-col gap-1.5",
            userPad,
          )}
        >
          <span className="sr-only">You</span>
          {turn.prompt.length > 0 ? (
            <p className="m-0 whitespace-pre-wrap break-words text-sm leading-6 text-fg">
              {turn.prompt}
            </p>
          ) : null}
          {capabilities.attachments && turn.attachments.length > 0 ? (
            <TurnAttachmentsStrip attachments={turn.attachments} />
          ) : null}
          {deliveryBadge ? (
            <span
              data-transcript-delivery={turn.delivery}
              className={cn(
                "self-end rounded-sm border px-1.5 py-0.5 text-xs font-medium",
                deliveryBadge.className,
              )}
            >
              {deliveryBadge.label}
            </span>
          ) : null}
        </article>
      ) : null}

      <article
        data-transcript-entry-kind="assistant_turn"
        data-turn-status={turn.status}
        data-turn-stop-reason={turn.stopReason ?? undefined}
        className={cn("flex min-w-0 flex-col", assistantGap)}
      >
        {isQuietCompleted ? (
          <span className="sr-only">Assistant response — completed</span>
        ) : (
          <header className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="text-xs font-semibold text-fg">Agent</span>
            <span
              data-transcript-turn-status-badge
              className={cn(
                "inline-flex shrink-0 items-center gap-1.5 rounded-sm border px-1.5 py-0.5 text-xs font-medium",
                statusBadge.className,
              )}
            >
              {turn.status === "streaming" ? <LoadingSpinner label="Streaming response" /> : null}
              {statusBadge.label}
            </span>
            {stopBadge &&
            !(turn.status === "cancelled" && turn.stopReason === "cancelled") &&
            !(turn.status === "failed" && turn.stopReason === "error") ? (
              <span
                data-transcript-stop-reason={turn.stopReason}
                className={cn(
                  "shrink-0 rounded-sm border px-1.5 py-0.5 text-xs font-medium",
                  stopBadge.className,
                )}
              >
                {stopBadge.label}
              </span>
            ) : null}
          </header>
        )}

        {turn.items.map((item) => {
          switch (item.kind) {
            case "text":
              return item.text.length > 0 ? (
                <FormattedMessageContent key={item.id} text={item.text} keyPrefix={item.id} />
              ) : null;
            case "tool":
              return (
                <LiveToolCard
                  key={item.id}
                  tool={item.tool}
                  density={density}
                  defaultExpanded={item.tool.diffs.length > 0}
                />
              );
            case "diff":
              return (
                <DiffBlockCard key={item.id} diff={item.diff} density={density} defaultExpanded />
              );
            case "plan":
              return capabilities.plans ? <TurnPlanCard key={item.id} steps={item.steps} /> : null;
            case "childWork":
              return capabilities.childWork ? (
                <TurnChildWorkCard key={item.id} tasks={item.tasks} />
              ) : null;
            case "unknown":
              return <UnknownUpdateNotice key={item.id} rawKind={item.rawKind} />;
          }
        })}

        {turn.diffSummary !== null ? <DiffFileTotalsBar summary={turn.diffSummary} /> : null}

        {capabilities.context && turn.context !== null ? (
          <TurnContextMeter used={turn.context.used} limit={turn.context.limit} />
        ) : null}

        {turn.receipts.length > 0 ? (
          <div className="flex min-w-0 flex-col gap-1.5">
            {turn.receipts.map((receipt) => (
              <TurnReceiptRow key={`${receipt.kind}:${receipt.requestId}`} receipt={receipt} />
            ))}
          </div>
        ) : null}

        {turn.error !== null ? (
          <div
            role="alert"
            data-transcript-turn-error={turn.error}
            className="flex min-w-0 items-start gap-2 rounded-md border border-error bg-surface px-3 py-2 text-xs text-error"
          >
            <AlertCircle aria-hidden className="mt-0.5 size-3.5 shrink-0" />
            <span className="min-w-0 break-words">{formatSessionErrorMessage(turn.error)}</span>
          </div>
        ) : null}

        {showActions ? (
          <TurnActions
            plainText={plainText}
            turnId={turn.turn.turnId}
            onQuoteText={onQuoteText}
            onScrollToTurn={onScrollToTurn}
          />
        ) : null}
      </article>
    </div>
  );
}
