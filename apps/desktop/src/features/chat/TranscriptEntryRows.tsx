import {
  AlertCircle,
  ArrowUp,
  Check,
  Copy,
  GitFork,
  MessageSquareQuote,
  ShieldAlert,
  ShieldCheck,
  ShieldOff,
  ShieldX,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { cn } from "../../design-system/cn";
import { LoadingSpinner, TruncatedLabel } from "../../design-system/primitives";
import "./chat-surfaces.css";
import type {
  AssistantTurnEntry,
  AssistantTurnStatus,
  ChatDensity,
  PermissionRequest,
  TurnStopReason,
  UserMessageEntry,
} from "./conversation-types";
import { FormattedMessageContent } from "./FormattedMessageContent";
import { ToolExecutionCard } from "./ToolExecutionCard";

type BadgeStyle = { readonly label: string; readonly className: string };

const COPY_RESET_MS = 1500;
const ISO_TIME_PATTERN = /T(\d{2}):(\d{2})/;

const ACTION_BUTTON_CLASS =
  "inline-flex size-6 cursor-pointer items-center justify-center rounded-sm bg-transparent text-fg-muted transition-[color,background-color,scale] duration-[var(--duration-press)] ease-out active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100 outline-none hover:bg-elevated hover:text-fg focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-offset-2 focus-visible:ring-offset-canvas disabled:pointer-events-none disabled:opacity-50";

const STATUS_BADGE_MAP: Record<AssistantTurnStatus, BadgeStyle> = {
  streaming: { label: "Streaming", className: "border-accent bg-surface text-accent" },
  waiting_for_permission: {
    label: "Waiting for permission",
    className: "border-warning bg-surface text-warning",
  },
  completed: { label: "Completed", className: "border-line-subtle bg-surface text-positive" },
  cancelled: { label: "Cancelled", className: "border-line-subtle bg-elevated text-fg-muted" },
  failed: { label: "Failed", className: "border-error bg-surface text-error" },
};

const STOP_REASON_MAP: Partial<Record<TurnStopReason, BadgeStyle>> = {
  permission_denied: {
    label: "Permission denied",
    className: "border-error bg-surface text-error",
  },
  permission_dismissed: {
    label: "Permission dismissed",
    className: "border-warning bg-surface text-warning",
  },
  cancelled: { label: "User cancelled", className: "border-line-subtle bg-elevated text-fg-muted" },
};

const RECEIPT_RESOLUTION_MAP: Record<PermissionRequest["resolution"]["status"], BadgeStyle> = {
  pending: { label: "Pending", className: "text-warning" },
  allowed: { label: "Allowed once", className: "text-positive" },
  denied: { label: "Denied", className: "text-error" },
  dismissed: { label: "Dismissed", className: "text-warning" },
  cancelled: { label: "Cancelled", className: "text-fg-muted" },
};

export function formatDisplayTimestamp(timestamp: string): string {
  const match = ISO_TIME_PATTERN.exec(timestamp);
  if (!match) return timestamp;
  const hourStr = match[1];
  const minute = match[2];
  if (hourStr === undefined || minute === undefined) return timestamp;
  const rawHour = Number(hourStr);
  const rawMinute = Number(minute);
  if (
    !Number.isInteger(rawHour) ||
    rawHour < 0 ||
    rawHour > 23 ||
    !Number.isInteger(rawMinute) ||
    rawMinute < 0 ||
    rawMinute > 59
  ) {
    return timestamp;
  }
  const period = rawHour >= 12 ? "PM" : "AM";
  const hour12 = rawHour % 12 === 0 ? 12 : rawHour % 12;
  return `${hour12}:${minute} ${period}`;
}

function PermissionReceiptIcon({
  status,
}: {
  readonly status: PermissionRequest["resolution"]["status"];
}) {
  if (status === "allowed") {
    return <ShieldCheck aria-hidden className="size-3.5 shrink-0 text-positive" />;
  }
  if (status === "denied") return <ShieldX aria-hidden className="size-3.5 shrink-0 text-error" />;
  if (status === "dismissed" || status === "pending") {
    return <ShieldAlert aria-hidden className="size-3.5 shrink-0 text-warning" />;
  }
  return <ShieldOff aria-hidden className="size-3.5 shrink-0 text-fg-muted" />;
}

function PermissionReceiptRow({
  receipt,
  densityClass,
}: {
  readonly receipt: PermissionRequest;
  readonly densityClass: string;
}) {
  const resolution = RECEIPT_RESOLUTION_MAP[receipt.resolution.status];
  return (
    <div
      data-chat-permission-receipt
      className={cn(
        "flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-md border border-line-subtle bg-surface text-xs",
        densityClass,
      )}
    >
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <PermissionReceiptIcon status={receipt.resolution.status} />
        <span className="shrink-0 font-medium text-fg">{receipt.action}</span>
        <span className="min-w-0 font-mono text-fg-muted">
          <TruncatedLabel text={receipt.target} />
        </span>
      </div>
      <span className={cn("shrink-0 font-medium", resolution.className)}>{resolution.label}</span>
    </div>
  );
}

function AssistantTurnActions({
  entry,
  showTimestamp,
  onQuoteText,
  onScrollToTurn,
}: {
  readonly entry: AssistantTurnEntry;
  readonly showTimestamp: boolean;
  readonly onQuoteText?: ((text: string) => void) | undefined;
  readonly onScrollToTurn?: ((turnId: string) => void) | undefined;
}) {
  const [copied, setCopied] = useState(false);
  const resetTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (resetTimerRef.current !== null) {
        window.clearTimeout(resetTimerRef.current);
        resetTimerRef.current = null;
      }
    };
  }, []);

  function handleCopy() {
    if (entry.text.length === 0) return;
    const clipboard = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
    if (!clipboard || typeof clipboard.writeText !== "function") return;

    const markCopied = () => {
      if (!mountedRef.current) return;
      if (resetTimerRef.current !== null) {
        window.clearTimeout(resetTimerRef.current);
      }
      setCopied(true);
      resetTimerRef.current = window.setTimeout(() => {
        resetTimerRef.current = null;
        if (mountedRef.current) {
          setCopied(false);
        }
      }, COPY_RESET_MS);
    };

    try {
      void Promise.resolve(clipboard.writeText(entry.text))
        .then(markCopied)
        .catch(() => {
          // reason: Clipboard writes may be rejected in headless or restricted contexts.
        });
    } catch {
      // reason: Clipboard API may throw synchronously when unavailable.
    }
  }

  const hasText = entry.text.length > 0;

  return (
    <div className="flex flex-wrap items-center gap-1 pt-0.5 text-fg-muted">
      <button
        type="button"
        aria-label="Copy response"
        title={copied ? "Copied" : "Copy response"}
        data-chat-copy-turn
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
        data-chat-quote-turn
        disabled={!onQuoteText || !hasText}
        onClick={() => onQuoteText?.(entry.text)}
        className={ACTION_BUTTON_CLASS}
      >
        <MessageSquareQuote aria-hidden className="size-3.5" />
      </button>
      <button
        type="button"
        disabled
        aria-label="Fork conversation (not supported in demo)"
        title="Forking is unavailable in the local demo"
        className={ACTION_BUTTON_CLASS}
      >
        <GitFork aria-hidden className="size-3.5" />
      </button>
      <button
        type="button"
        aria-label="Scroll to prompt"
        title="Scroll to prompt"
        data-chat-scroll-to-prompt
        disabled={!onScrollToTurn}
        onClick={() => onScrollToTurn?.(entry.turnId)}
        className={ACTION_BUTTON_CLASS}
      >
        <ArrowUp aria-hidden className="size-3.5" />
      </button>
      {showTimestamp && entry.timestamp.length > 0 ? (
        <time className="ml-1 text-xs text-fg-muted tabular-nums">
          {formatDisplayTimestamp(entry.timestamp)}
        </time>
      ) : null}
    </div>
  );
}

export function UserMessageRow({
  entry,
  densityClass,
}: {
  readonly entry: UserMessageEntry;
  readonly densityClass: string;
}) {
  return (
    <article
      data-chat-entry-kind="user_message"
      data-chat-turn-id={entry.turnId}
      className={cn(
        "chat-user-bubble ml-auto flex min-w-0 max-w-[82%] flex-col gap-1",
        densityClass,
      )}
    >
      <span className="sr-only">
        You{entry.timestamp.length > 0 ? ` — ${formatDisplayTimestamp(entry.timestamp)}` : ""}
      </span>
      <p className="m-0 whitespace-pre-wrap break-words text-sm leading-6 text-fg">{entry.text}</p>
    </article>
  );
}

export function AssistantTurnRow({
  entry,
  density,
  turnGapClass,
  receiptClass,
  onQuoteText,
  onScrollToTurn,
}: {
  readonly entry: AssistantTurnEntry;
  readonly density: ChatDensity;
  readonly turnGapClass: string;
  readonly receiptClass: string;
  readonly onQuoteText?: ((text: string) => void) | undefined;
  readonly onScrollToTurn?: ((turnId: string) => void) | undefined;
}) {
  const statusBadge = STATUS_BADGE_MAP[entry.status];
  const stopReasonBadge = entry.stopReason ? STOP_REASON_MAP[entry.stopReason] : undefined;
  const isQuietCompleted =
    entry.status === "completed" && (!entry.stopReason || entry.stopReason === "end_turn");
  const showActions = entry.text.length > 0 || entry.status !== "streaming";

  return (
    <article
      data-chat-entry-kind="assistant_turn"
      data-turn-status={entry.status}
      className={cn("flex min-w-0 flex-col", turnGapClass)}
    >
      {isQuietCompleted ? (
        <span className="sr-only">Simulated assistant response — completed</span>
      ) : (
        <header className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="text-xs font-semibold text-fg">Machina Agent</span>
          <span className="shrink-0 rounded-sm border border-line-subtle bg-elevated px-1.5 py-0.5 text-xs text-fg-muted">
            Demo · Simulated
          </span>
          <span
            data-chat-turn-status-badge
            className={cn(
              "inline-flex shrink-0 items-center gap-1.5 rounded-sm border px-1.5 py-0.5 text-xs font-medium",
              statusBadge.className,
            )}
          >
            {entry.status === "streaming" ? <LoadingSpinner label="Streaming response" /> : null}
            {statusBadge.label}
          </span>
          {stopReasonBadge ? (
            <span
              data-chat-stop-reason={entry.stopReason}
              className={cn(
                "shrink-0 rounded-sm border px-1.5 py-0.5 text-xs font-medium",
                stopReasonBadge.className,
              )}
            >
              {stopReasonBadge.label}
            </span>
          ) : null}
          {entry.timestamp.length > 0 ? (
            <time className="ml-auto text-xs text-fg-muted tabular-nums">
              {formatDisplayTimestamp(entry.timestamp)}
            </time>
          ) : null}
        </header>
      )}
      {entry.text.length > 0 ? (
        <FormattedMessageContent text={entry.text} keyPrefix={entry.id} />
      ) : null}
      {entry.toolCalls.length > 0 ? (
        <div className="flex min-w-0 flex-col gap-2">
          {entry.toolCalls.map((toolCall) => (
            <ToolExecutionCard key={toolCall.id} toolCall={toolCall} density={density} />
          ))}
        </div>
      ) : null}
      {entry.permissionReceipts.length > 0 ? (
        <div className="flex min-w-0 flex-col gap-1.5">
          {entry.permissionReceipts.map((receipt) => (
            <PermissionReceiptRow
              key={receipt.requestId}
              receipt={receipt}
              densityClass={receiptClass}
            />
          ))}
        </div>
      ) : null}
      {entry.errorMessage ? (
        <div
          role="alert"
          className="flex min-w-0 items-start gap-2 rounded-md border border-error bg-surface px-3 py-2 text-xs text-error"
        >
          <AlertCircle aria-hidden className="mt-0.5 size-3.5 shrink-0" />
          <span className="min-w-0 break-words">{entry.errorMessage}</span>
        </div>
      ) : null}
      {showActions ? (
        <AssistantTurnActions
          entry={entry}
          showTimestamp={isQuietCompleted}
          onQuoteText={onQuoteText}
          onScrollToTurn={onScrollToTurn}
        />
      ) : null}
    </article>
  );
}
