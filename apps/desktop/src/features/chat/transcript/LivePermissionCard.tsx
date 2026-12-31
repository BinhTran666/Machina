import { ShieldAlert } from "lucide-react";
import { Fragment, type KeyboardEvent, type ReactNode, useId, useRef, useState } from "react";
import type { PermissionDecision, TurnRef, TurnUpdate } from "../../../bindings/bindings";
import { cn } from "../../../design-system/cn";
import { Button, SecuritySurface } from "../../../design-system/primitives";
import type { ChatDensity } from "../conversation-types";
import { type ChatView, matchesPendingReply } from "../session-contract";
import { createScopedPermissionReply } from "./input-form";
import { formatHostLabel } from "./transcript-projection";

export type LivePermissionCardProps = {
  readonly view: ChatView;
  readonly turn: TurnRef;
  readonly request: Extract<TurnUpdate, { kind: "permissionRequested" }>;
  readonly actionable: boolean;
  readonly invalidReason?: string | null | undefined;
  readonly density?: ChatDensity | undefined;
  readonly onActionComplete?: (() => void) | undefined;
};

const CARD_PADDING: Readonly<Record<ChatDensity, string>> = {
  compact: "gap-2 p-2.5",
  comfortable: "gap-3 p-3.5",
};

function renderBreakablePath(text: string): ReactNode {
  const segments = text.split("/");
  if (segments.length <= 1) return text;
  const counts = new Map<string, number>();
  return segments.map((segment, index) => {
    const seen = (counts.get(segment) ?? 0) + 1;
    counts.set(segment, seen);
    const key = JSON.stringify([segment, seen]);
    return (
      <Fragment key={key}>
        {index > 0 ? (
          <>
            /<wbr />
          </>
        ) : null}
        {segment}
      </Fragment>
    );
  });
}

/** Theme-locked card for scoped permission requests matching the ChatView contract. */
export function LivePermissionCard({
  view,
  turn,
  request,
  actionable,
  invalidReason,
  density = "comfortable",
  onActionComplete,
}: LivePermissionCardProps) {
  const titleId = useId();
  const emittedRef = useRef(false);
  const [submittedDecision, setSubmittedDecision] = useState<PermissionDecision | null>(null);
  const canAct = actionable && submittedDecision === null;

  const emitDecision = (decision: PermissionDecision) => {
    if (!canAct || emittedRef.current) return;
    const reply = createScopedPermissionReply(view.scope, turn, request.requestId, decision);
    if (!matchesPendingReply(view, reply)) return;
    emittedRef.current = true;
    setSubmittedDecision(decision);
    view.onReply(reply);
    onActionComplete?.();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === "Escape" && canAct) {
      event.preventDefault();
      emitDecision("dismiss");
    }
  };

  const statusNote =
    submittedDecision !== null
      ? `Response sent: ${submittedDecision === "allowOnce" ? "Allow once" : submittedDecision === "deny" ? "Deny" : "Dismiss"}.`
      : !actionable
        ? (invalidReason ?? "This request is no longer actionable.")
        : null;

  return (
    <SecuritySurface>
      <section
        role="region"
        aria-labelledby={titleId}
        data-transcript-permission-prompt={request.requestId}
        data-transcript-actionable={canAct ? "true" : "false"}
        onKeyDown={handleKeyDown}
        className={cn(
          "@container flex max-h-full min-h-0 flex-col rounded-lg border border-line shadow-xs",
          CARD_PADDING[density],
        )}
      >
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <ShieldAlert aria-hidden className="size-4 shrink-0 text-warning" />
          <h3 id={titleId} className="m-0 min-w-0 flex-1 text-sm font-semibold text-fg">
            Permission required
          </h3>
          <span className="shrink-0 rounded-sm border border-line-subtle bg-elevated px-1.5 py-0.5 text-xs font-medium text-fg-muted">
            Scoped
          </span>
        </div>

        <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto overscroll-contain py-0.5 [scrollbar-width:thin]">
          <dl className="m-0 grid grid-cols-1 gap-x-3 gap-y-0.5 text-xs @sm:grid-cols-[auto_minmax(0,1fr)] @sm:gap-y-1">
            <dt className="text-fg-muted">Action</dt>
            <dd className="m-0 min-w-0 [overflow-wrap:anywhere] font-medium text-fg">
              {request.action}
            </dd>
            <dt className="text-fg-muted">Target</dt>
            <dd className="m-0 min-w-0 font-mono text-fg [overflow-wrap:anywhere]">
              {renderBreakablePath(request.target)}
            </dd>
            <dt className="text-fg-muted">Context</dt>
            <dd className="m-0 min-w-0 font-mono text-fg-muted [overflow-wrap:anywhere]">
              {formatHostLabel(view.scope.host)} · {renderBreakablePath(view.scope.worktreeId)} ·{" "}
              {view.scope.providerId} profile #{view.scope.profileId} · {view.scope.sessionId} (
              {view.scope.attemptId})
            </dd>
            <dt className="text-fg-muted">Request</dt>
            <dd className="m-0 flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 font-mono text-fg-muted">
              <span className="max-w-full [overflow-wrap:anywhere]">
                {turn.turnId}/{turn.submissionId}
              </span>
              <span aria-hidden>·</span>
              <span className="max-w-full [overflow-wrap:anywhere]">{request.requestId}</span>
              <span aria-hidden>·</span>
              <span className="max-w-full [overflow-wrap:anywhere]">tool {request.toolCallId}</span>
            </dd>
          </dl>

          {statusNote !== null ? (
            <p
              role="status"
              data-transcript-invalid-notice
              className="m-0 rounded-sm border border-line-subtle bg-elevated px-2.5 py-1.5 text-xs text-fg-muted"
            >
              {statusNote}
            </p>
          ) : null}
        </div>

        <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-line-subtle pt-2">
          <Button
            variant="ghost"
            size="sm"
            data-transcript-permission-dismiss
            disabled={!canAct}
            onClick={() => emitDecision("dismiss")}
          >
            Dismiss
          </Button>
          <Button
            variant="outline"
            size="sm"
            data-transcript-permission-deny
            disabled={!canAct}
            onClick={() => emitDecision("deny")}
          >
            Deny
          </Button>
          <Button
            variant="default"
            size="sm"
            data-transcript-permission-allow
            disabled={!canAct}
            onClick={() => emitDecision("allowOnce")}
          >
            Allow once
          </Button>
        </div>
      </section>
    </SecuritySurface>
  );
}
