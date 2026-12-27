import { ArrowDown, MessageSquare } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Button, LoadingSpinner, TruncatedLabel } from "../../design-system/primitives";
import "./chat-surfaces.css";
import type { ChatDensity, SessionPhase, TranscriptEntry } from "./conversation-types";
import type { ChatSessionRef } from "./session-identity";
import { formatSessionBadge } from "./session-identity";
import { AssistantTurnRow, UserMessageRow } from "./TranscriptEntryRows";

export type MessageTranscriptProps = {
  readonly session: ChatSessionRef;
  readonly entries: readonly TranscriptEntry[];
  readonly phase: SessionPhase;
  readonly density?: ChatDensity | undefined;
  readonly onSelectStarterPrompt?: ((text: string) => void) | undefined;
  readonly onQuoteText?: ((text: string) => void) | undefined;
};

const FOLLOW_THRESHOLD_PX = 36;
const STARTER_PROMPTS = [
  "Summarize this worktree",
  "Plan a refactor step by step",
  "Preview a permission prompt",
] as const;

type DensityStyle = {
  readonly content: string;
  readonly userCard: string;
  readonly assistantTurn: string;
  readonly receiptRow: string;
};

const DENSITY_CLASSES: Record<ChatDensity, DensityStyle> = {
  compact: {
    content: "mx-auto flex w-full max-w-3xl flex-col gap-3 px-3 py-3 @sm:px-5",
    userCard: "px-3 py-2",
    assistantTurn: "gap-2",
    receiptRow: "px-2.5 py-1.5",
  },
  comfortable: {
    content: "mx-auto flex w-full max-w-3xl flex-col gap-5 px-3 py-5 @sm:px-6",
    userCard: "px-4 py-2.5",
    assistantTurn: "gap-3",
    receiptRow: "px-3 py-2",
  },
};

function getContentSignature(entries: readonly TranscriptEntry[], phase: SessionPhase): string {
  const lastEntry = entries[entries.length - 1];
  const lastAssistant = lastEntry?.kind === "assistant_turn" ? lastEntry : undefined;
  const lastTool = lastAssistant?.toolCalls[lastAssistant.toolCalls.length - 1];
  return [
    entries.length,
    lastEntry?.id ?? "",
    lastAssistant?.text.length ?? 0,
    lastAssistant?.toolCalls.length ?? 0,
    lastAssistant?.permissionReceipts.length ?? 0,
    lastAssistant?.status ?? "",
    lastTool?.output.length ?? 0,
    lastTool?.status ?? "",
    phase.kind,
  ].join(":");
}

function EmptyTranscript({
  session,
  onSelectStarterPrompt,
}: {
  readonly session: ChatSessionRef;
  readonly onSelectStarterPrompt?: ((text: string) => void) | undefined;
}) {
  return (
    <div
      data-chat-empty-state
      className="mx-auto flex min-h-full w-full max-w-lg flex-col items-center justify-center gap-4 px-4 py-8 text-center"
    >
      <div className="rounded-md border border-line-subtle bg-surface p-2.5 text-fg-muted">
        <MessageSquare aria-hidden className="size-5" />
      </div>
      <div className="flex min-w-0 max-w-full flex-col items-center gap-1.5">
        <div className="flex max-w-full flex-wrap items-center justify-center gap-2">
          <span className="min-w-0 max-w-full text-sm font-semibold text-fg">
            <TruncatedLabel text={formatSessionBadge(session)} />
          </span>
          <span className="shrink-0 rounded-sm border border-line-subtle bg-elevated px-1.5 py-0.5 text-xs text-fg-muted">
            Demo · Simulated
          </span>
        </div>
        <p className="m-0 max-w-md text-xs leading-relaxed text-fg-muted">
          Local preview conversation. Replies and tool calls are simulated and do not run commands
          on this host.
        </p>
      </div>
      <div className="flex flex-wrap items-center justify-center gap-2">
        {STARTER_PROMPTS.map((prompt) => (
          <Button
            key={prompt}
            variant="secondary"
            size="sm"
            onClick={() => onSelectStarterPrompt?.(prompt)}
          >
            {prompt}
          </Button>
        ))}
      </div>
    </div>
  );
}

/**
 * Scrollable conversation log with sticky-bottom follow, reader scroll preservation,
 * and a floating Jump to latest control when scrolled above the bottom threshold.
 */
export function MessageTranscript({
  session,
  entries,
  phase,
  density = "comfortable",
  onSelectStarterPrompt,
  onQuoteText,
}: MessageTranscriptProps) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const isFollowingRef = useRef(true);
  const lastViewportHeightRef = useRef(0);
  const lastScrollTopRef = useRef(0);
  const [showJumpToLatest, setShowJumpToLatest] = useState(false);

  const densityStyles = DENSITY_CLASSES[density];
  const contentSignature = getContentSignature(entries, phase);

  useLayoutEffect(() => {
    const el = viewportRef.current;
    if (!el || !isFollowingRef.current) return;
    el.scrollTop = el.scrollHeight;
    lastViewportHeightRef.current = el.clientHeight;
    lastScrollTopRef.current = el.scrollTop;
  }, [contentSignature]);

  useEffect(() => {
    const viewport = viewportRef.current;
    const content = contentRef.current;
    if (!viewport || !content || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (isFollowingRef.current) {
        viewport.scrollTop = viewport.scrollHeight;
        lastViewportHeightRef.current = viewport.clientHeight;
        lastScrollTopRef.current = viewport.scrollTop;
      }
    });
    observer.observe(viewport);
    observer.observe(content);
    return () => observer.disconnect();
  }, []);

  function handleScroll() {
    const el = viewportRef.current;
    if (!el) return;
    if (isFollowingRef.current && el.clientHeight < lastViewportHeightRef.current) {
      el.scrollTop = el.scrollHeight;
      lastViewportHeightRef.current = el.clientHeight;
      lastScrollTopRef.current = el.scrollTop;
      return;
    }
    lastViewportHeightRef.current = el.clientHeight;
    lastScrollTopRef.current = el.scrollTop;
    const following = el.scrollHeight - el.scrollTop - el.clientHeight <= FOLLOW_THRESHOLD_PX;
    isFollowingRef.current = following;
    setShowJumpToLatest((prev) => (prev === !following ? prev : !following));
  }

  function handleJumpToLatest() {
    isFollowingRef.current = true;
    setShowJumpToLatest(false);
    const el = viewportRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
      lastViewportHeightRef.current = el.clientHeight;
      lastScrollTopRef.current = el.scrollTop;
    }
  }

  function handleScrollToTurn(turnId: string) {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const candidates = viewport.querySelectorAll<HTMLElement>(
      '[data-chat-entry-kind="user_message"][data-chat-turn-id]',
    );
    let target: HTMLElement | undefined;
    for (const candidate of candidates) {
      if (candidate.dataset.chatTurnId === turnId) {
        target = candidate;
        break;
      }
    }
    if (!target) return;
    isFollowingRef.current = false;
    const reducedMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    target.scrollIntoView({
      behavior: reducedMotion ? "auto" : "smooth",
      block: "center",
    });
    lastViewportHeightRef.current = viewport.clientHeight;
    lastScrollTopRef.current = viewport.scrollTop;
    const away =
      viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight > FOLLOW_THRESHOLD_PX;
    setShowJumpToLatest((prev) => (prev === away ? prev : away));
  }

  const isEmpty = entries.length === 0 && phase.kind !== "sending";
  return (
    <div className="chat-canvas-surface @container relative flex min-h-0 flex-1 flex-col">
      <div
        ref={viewportRef}
        data-chat-transcript-viewport
        tabIndex={0}
        role="log"
        aria-label={`Conversation transcript for ${formatSessionBadge(session)}`}
        aria-live="polite"
        onScroll={handleScroll}
        className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain outline-none focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-inset"
      >
        {isEmpty ? (
          <div ref={contentRef} className="min-h-full">
            <EmptyTranscript session={session} onSelectStarterPrompt={onSelectStarterPrompt} />
          </div>
        ) : (
          <div ref={contentRef} className={densityStyles.content}>
            {entries.map((entry) =>
              entry.kind === "user_message" ? (
                <UserMessageRow
                  key={entry.id}
                  entry={entry}
                  densityClass={densityStyles.userCard}
                />
              ) : (
                <AssistantTurnRow
                  key={entry.id}
                  entry={entry}
                  density={density}
                  turnGapClass={densityStyles.assistantTurn}
                  receiptClass={densityStyles.receiptRow}
                  onQuoteText={onQuoteText}
                  onScrollToTurn={handleScrollToTurn}
                />
              ),
            )}
            {phase.kind === "sending" ? (
              <div
                data-chat-sending-indicator
                className="flex items-center gap-2 rounded-md border border-line-subtle bg-surface px-3 py-2 text-xs text-fg-muted"
              >
                <LoadingSpinner label="Sending to simulated agent" />
                <span>Sending to simulated agent…</span>
              </div>
            ) : null}
          </div>
        )}
      </div>
      {showJumpToLatest ? (
        <div
          data-chat-jump-dock
          className="flex shrink-0 items-center justify-center border-t border-line-subtle bg-surface px-3 py-1.5"
        >
          <Button
            variant="secondary"
            size="sm"
            data-chat-jump-to-latest
            onClick={handleJumpToLatest}
          >
            <ArrowDown aria-hidden />
            Jump to latest
          </Button>
        </div>
      ) : null}
    </div>
  );
}
