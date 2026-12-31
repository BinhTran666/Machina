import { AlertCircle } from "lucide-react";
import { type FocusEvent, type RefObject, useEffect, useRef } from "react";
import { cn } from "../../../design-system/cn";
import type { ChatDensity } from "../conversation-types";
import type { ChatView } from "../session-contract";
import type { InputFieldSpec } from "./input-form";
import { LiveInputCard } from "./LiveInputCard";
import { LivePermissionCard } from "./LivePermissionCard";
import { projectChatView, toTurnKey, type TranscriptAttachment } from "./transcript-projection";
import "./transcript-surfaces.css";
import { TranscriptViewport } from "./TranscriptViewport";

export type AgentTranscriptProps = {
  readonly view: ChatView;
  readonly density?: ChatDensity | undefined;
  readonly turnAttachments?: Readonly<Record<string, readonly TranscriptAttachment[]>> | undefined;
  readonly pendingInputFields?: readonly InputFieldSpec[] | undefined;
  readonly returnFocusRef?: RefObject<HTMLElement | null> | undefined;
  readonly onQuoteText?: ((text: string) => void) | undefined;
  readonly className?: string | undefined;
};

const DOCK_PADDING: Readonly<Record<ChatDensity, string>> = {
  compact: "px-2.5 pb-2 @sm:px-4",
  comfortable: "px-3 pb-2 @sm:px-6",
};

/**
 * Controlled live transcript consuming ChatView unchanged and emitting scoped ChatReply actions.
 * Keys scroll and turn state by session identity and locks approvals in SecuritySurface.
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
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const promptDockRef = useRef<HTMLDivElement>(null);
  const focusInPromptRef = useRef(false);

  const projected = projectChatView(view, turnAttachments);
  const activePromptKey =
    view.pending !== null && projected.pendingActionable
      ? `${projected.sessionKey}:${toTurnKey(view.pending.turn)}:${view.pending.request.requestId}`
      : null;
  const prevActivePromptKeyRef = useRef<string | null>(activePromptKey);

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
      <TranscriptViewport
        key={projected.sessionKey}
        view={view}
        projected={projected}
        capabilities={view.capabilities}
        density={density}
        error={view.error}
        onQuoteText={onQuoteText}
        onViewportRef={(node) => {
          viewportRef.current = node;
        }}
      />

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
