import { AlertCircle, ArrowDown, MessageSquare } from "lucide-react";
import {
  type FocusEvent,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { cn } from "../../../design-system/cn";
import { Button } from "../../../design-system/primitives";
import type { ChatDensity } from "../conversation-types";
import type { ChatView } from "../session-contract";
import type { InputFieldSpec } from "./input-form";
import { LiveInputCard } from "./LiveInputCard";
import { LivePermissionCard } from "./LivePermissionCard";
import { LiveTurnRow } from "./LiveTurnRow";
import {
  formatSessionErrorMessage,
  projectChatView,
  toTurnKey,
  type TranscriptAttachment,
} from "./transcript-projection";
import "./transcript-surfaces.css";

export type AgentTranscriptProps = {
  readonly view: ChatView;
  readonly density?: ChatDensity | undefined;
  readonly turnAttachments?: Readonly<Record<string, readonly TranscriptAttachment[]>> | undefined;
  readonly pendingInputFields?: readonly InputFieldSpec[] | undefined;
  readonly returnFocusRef?: RefObject<HTMLElement | null> | undefined;
  readonly onQuoteText?: ((text: string) => void) | undefined;
  readonly className?: string | undefined;
};

const FOLLOW_THRESHOLD_PX = 36;

const CONTENT_PADDING: Readonly<Record<ChatDensity, string>> = {
  compact: "mx-auto flex w-full max-w-3xl flex-col gap-3 px-3 py-3 @sm:px-5",
  comfortable: "mx-auto flex w-full max-w-3xl flex-col gap-5 px-3 py-5 @sm:px-6",
};

const DOCK_PADDING: Readonly<Record<ChatDensity, string>> = {
  compact: "px-2.5 pb-2 @sm:px-4",
  comfortable: "px-3 pb-2 @sm:px-6",
};

function getScrollSignature(view: ChatView): string {
  const lastTurn = view.turns[view.turns.length - 1];
  const lastUpdate = lastTurn?.updates[lastTurn.updates.length - 1];
  return [
    view.turns.length,
    lastTurn ? toTurnKey(lastTurn.turn) : "",
    lastTurn?.updates.length ?? 0,
    lastUpdate?.kind === "text"
      ? lastUpdate.delta.length
      : lastUpdate?.kind === "tool"
        ? lastUpdate.output.length
        : 0,
    view.pending?.request.requestId ?? "",
    view.error ?? "",
  ].join(":");
}

/**
 * Controlled live transcript consuming ChatView unchanged and emitting scoped ChatReply actions.
 * Preserves reader scroll position, renders inline diffs and tool cards, and locks approvals in SecuritySurface.
 */
export function AgentTranscript({
  view,
  density = "comfortable",
  turnAttachments,
  pendingInputFields,
  returnFocusRef,
  onQuoteText,
  className,
}: AgentTranscriptProps) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const promptDockRef = useRef<HTMLDivElement>(null);
  const isFollowingRef = useRef(true);
  const lastViewportHeightRef = useRef(0);
  const focusInPromptRef = useRef(false);
  const [showJumpToLatest, setShowJumpToLatest] = useState(false);

  const projected = projectChatView(view, turnAttachments);
  const activePromptKey =
    view.pending !== null && projected.pendingActionable
      ? `${projected.sessionKey}:${toTurnKey(view.pending.turn)}:${view.pending.request.requestId}`
      : null;
  const prevActivePromptKeyRef = useRef<string | null>(activePromptKey);
  const scrollSignature = getScrollSignature(view);

  useLayoutEffect(() => {
    const el = viewportRef.current;
    if (!el || !isFollowingRef.current) return;
    el.scrollTop = el.scrollHeight;
    lastViewportHeightRef.current = el.clientHeight;
  }, [scrollSignature]);

  useEffect(() => {
    const viewport = viewportRef.current;
    const content = contentRef.current;
    if (!viewport || !content || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (isFollowingRef.current) {
        viewport.scrollTop = viewport.scrollHeight;
        lastViewportHeightRef.current = viewport.clientHeight;
      }
    });
    observer.observe(viewport);
    observer.observe(content);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const prevKey = prevActivePromptKeyRef.current;
    prevActivePromptKeyRef.current = activePromptKey;
    if (prevKey !== null && prevKey !== activePromptKey && focusInPromptRef.current) {
      const activeEl = document.activeElement;
      const focusEscaped =
        activePromptKey === null ||
        activeEl === document.body ||
        !(promptDockRef.current?.contains(activeEl) ?? false);
      if (focusEscaped) {
        focusInPromptRef.current = false;
        (returnFocusRef?.current ?? viewportRef.current)?.focus({ preventScroll: true });
      }
    }
  }, [activePromptKey, returnFocusRef]);

  const handleActionComplete = () => {
    focusInPromptRef.current = false;
    (returnFocusRef?.current ?? viewportRef.current)?.focus({ preventScroll: true });
  };

  const handleDockFocusCapture = () => {
    focusInPromptRef.current = true;
  };

  const handleDockBlurCapture = (event: FocusEvent<HTMLDivElement>) => {
    const nextTarget = event.relatedTarget;
    if (nextTarget instanceof Node && promptDockRef.current?.contains(nextTarget)) return;
    if (nextTarget !== null) {
      focusInPromptRef.current = false;
    }
  };

  const handleScroll = () => {
    const el = viewportRef.current;
    if (!el) return;
    if (isFollowingRef.current && el.clientHeight < lastViewportHeightRef.current) {
      el.scrollTop = el.scrollHeight;
      lastViewportHeightRef.current = el.clientHeight;
      return;
    }
    lastViewportHeightRef.current = el.clientHeight;
    const following = el.scrollHeight - el.scrollTop - el.clientHeight <= FOLLOW_THRESHOLD_PX;
    isFollowingRef.current = following;
    setShowJumpToLatest((prev) => (prev === !following ? prev : !following));
  };

  const handleJumpToLatest = () => {
    isFollowingRef.current = true;
    setShowJumpToLatest(false);
    const el = viewportRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
      lastViewportHeightRef.current = el.clientHeight;
      el.focus({ preventScroll: true });
    }
  };

  const handleScrollToTurn = (turnId: string) => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const candidates = viewport.querySelectorAll<HTMLElement>(
      '[data-transcript-entry-kind="user_message"][data-transcript-turn-id]',
    );
    let target: HTMLElement | undefined;
    for (const candidate of candidates) {
      if (candidate.dataset.transcriptTurnId === turnId) {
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
    target.scrollIntoView({ behavior: reducedMotion ? "auto" : "smooth", block: "center" });
    lastViewportHeightRef.current = viewport.clientHeight;
    const away =
      viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight > FOLLOW_THRESHOLD_PX;
    setShowJumpToLatest((prev) => (prev === away ? prev : away));
  };

  const isEmpty = projected.turns.length === 0 && view.error === null && view.pending === null;

  return (
    <div
      data-agent-transcript
      data-transcript-session-key={projected.sessionKey}
      data-density={density}
      className={cn(
        "transcript-canvas-surface @container relative flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden text-fg",
        className,
      )}
    >
      <div
        ref={viewportRef}
        data-transcript-viewport
        tabIndex={0}
        role="log"
        aria-label={`Agent transcript for ${view.scope.worktreeId} / ${view.scope.sessionId}`}
        aria-live="polite"
        onScroll={handleScroll}
        className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain outline-none focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-inset"
      >
        {isEmpty ? (
          <div
            ref={contentRef}
            data-transcript-empty-state
            className="mx-auto flex min-h-full w-full max-w-lg flex-col items-center justify-center gap-3 px-4 py-8 text-center"
          >
            <div className="rounded-md border border-line-subtle bg-surface p-2.5 text-fg-muted">
              <MessageSquare aria-hidden className="size-5" />
            </div>
            <p className="m-0 text-sm font-semibold text-fg">
              {view.scope.worktreeId} / {view.scope.sessionId}
            </p>
            <p className="m-0 text-xs text-fg-muted">No messages yet on {projected.hostLabel}.</p>
          </div>
        ) : (
          <div ref={contentRef} className={CONTENT_PADDING[density]}>
            {projected.turns.map((turn) => (
              <LiveTurnRow
                key={turn.turnKey}
                turn={turn}
                capabilities={view.capabilities}
                density={density}
                onQuoteText={onQuoteText}
                onScrollToTurn={handleScrollToTurn}
              />
            ))}
            {view.error !== null ? (
              <div
                role="alert"
                data-transcript-session-error={view.error}
                className="flex min-w-0 items-start gap-2 rounded-md border border-error bg-surface px-3 py-2 text-xs text-error"
              >
                <AlertCircle aria-hidden className="mt-0.5 size-3.5 shrink-0" />
                <span className="min-w-0 break-words">{formatSessionErrorMessage(view.error)}</span>
              </div>
            ) : null}
          </div>
        )}
      </div>

      {showJumpToLatest ? (
        <div className="flex shrink-0 items-center justify-center border-t border-line-subtle bg-surface px-3 py-1.5">
          <Button
            variant="secondary"
            size="sm"
            data-transcript-jump-to-latest
            onClick={handleJumpToLatest}
          >
            <ArrowDown aria-hidden />
            Jump to latest
          </Button>
        </div>
      ) : null}

      {view.pending !== null ? (
        <div
          ref={promptDockRef}
          data-transcript-pending-dock
          onFocusCapture={handleDockFocusCapture}
          onBlurCapture={handleDockBlurCapture}
          className={cn(
            "transcript-canvas-surface flex max-h-[55%] shrink-0 flex-col pt-2",
            DOCK_PADDING[density],
          )}
        >
          <div className="mx-auto flex min-h-0 w-full max-w-3xl flex-1 flex-col">
            {projected.pendingActionable && activePromptKey !== null ? (
              view.pending.request.kind === "permissionRequested" ? (
                <LivePermissionCard
                  key={activePromptKey}
                  view={view}
                  turn={view.pending.turn}
                  request={view.pending.request}
                  actionable
                  density={density}
                  onActionComplete={handleActionComplete}
                />
              ) : (
                <LiveInputCard
                  key={activePromptKey}
                  view={view}
                  turn={view.pending.turn}
                  request={view.pending.request}
                  fields={pendingInputFields}
                  actionable
                  density={density}
                  onActionComplete={handleActionComplete}
                />
              )
            ) : (
              <div
                role="status"
                data-transcript-pending-invalidated
                className="flex min-w-0 items-start gap-2 rounded-md border border-line-subtle bg-elevated px-3 py-2 text-xs text-fg-muted"
              >
                <AlertCircle aria-hidden className="mt-0.5 size-3.5 shrink-0 text-warning" />
                <span className="min-w-0 break-words">
                  {projected.pendingInvalidReason ??
                    "This pending request is no longer actionable."}
                </span>
              </div>
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}
