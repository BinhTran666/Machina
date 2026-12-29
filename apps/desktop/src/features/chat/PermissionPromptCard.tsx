import { ShieldAlert } from "lucide-react";
import { Fragment, type KeyboardEvent, useId } from "react";
import { cn } from "../../design-system/cn";
import { Button, SecuritySurface } from "../../design-system/primitives";
import type {
  ChatDensity,
  PermissionDecision,
  PermissionRequest,
  PermissionResolution,
} from "./conversation-types";
import { formatSessionBadge } from "./session-identity";

export type PermissionPromptCardProps = {
  readonly request: PermissionRequest;
  readonly density?: ChatDensity | undefined;
  readonly onDecide: (requestId: string, decision: PermissionDecision) => void;
};

type ResolvedStatus = Exclude<PermissionResolution["status"], "pending">;

type ResolutionMeta = {
  readonly label: string;
  readonly className: string;
};

const CARD_PADDING_BY_DENSITY: Readonly<Record<ChatDensity, string>> = {
  compact: "gap-2 p-2.5",
  comfortable: "gap-3 p-3.5",
};

function renderCommandTokens(command: string) {
  const parts = command.split(/(\s+)/);
  const counts = new Map<string, number>();
  return parts.map((part) => {
    const seen = (counts.get(part) ?? 0) + 1;
    counts.set(part, seen);
    const key = JSON.stringify([part, seen]);
    if (/^\s+$/.test(part)) return <Fragment key={key}>{part}</Fragment>;
    return (
      <span key={key} className="max-w-full whitespace-pre-wrap [overflow-wrap:anywhere]">
        {part}
      </span>
    );
  });
}

const RESOLUTION_META: Readonly<Record<ResolvedStatus, ResolutionMeta>> = {
  allowed: { label: "Allowed once (simulated)", className: "text-positive" },
  denied: { label: "Denied", className: "text-error" },
  dismissed: { label: "Dismissed", className: "text-fg-muted" },
  cancelled: { label: "Cancelled", className: "text-fg-muted" },
};

/** Theme-locked card for simulated tool permission requests inside a conversation. */
export function PermissionPromptCard({
  request,
  density = "comfortable",
  onDecide,
}: PermissionPromptCardProps) {
  const titleId = useId();
  const resolution = request.resolution;
  const isPending = resolution.status === "pending";
  const hasCommandPreview =
    request.commandPreview !== undefined && request.commandPreview.length > 0;

  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === "Escape" && isPending) {
      event.preventDefault();
      onDecide(request.requestId, "dismiss");
    }
  };

  return (
    <SecuritySurface>
      <section
        role="region"
        aria-labelledby={titleId}
        data-chat-permission-prompt={request.requestId}
        onKeyDown={handleKeyDown}
        className={cn(
          "@container flex max-h-full min-h-0 flex-col rounded-lg border border-line shadow-xs",
          CARD_PADDING_BY_DENSITY[density],
        )}
      >
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <ShieldAlert aria-hidden className="size-4 shrink-0 text-warning" />
          <h3 id={titleId} className="m-0 min-w-0 flex-1 text-sm font-semibold text-fg">
            Simulated permission required
          </h3>
          <span className="shrink-0 rounded-sm border border-line-subtle bg-elevated px-1.5 py-0.5 text-xs font-medium text-fg-muted">
            Demo
          </span>
        </div>

        <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto overscroll-contain py-0.5 [scrollbar-width:thin]">
          <dl className="m-0 grid grid-cols-1 gap-x-3 gap-y-0.5 text-xs @sm:grid-cols-[auto_minmax(0,1fr)] @sm:gap-y-1">
            <dt className="text-fg-muted">Action</dt>
            <dd className="m-0 min-w-0 [overflow-wrap:anywhere] text-fg">{request.action}</dd>
            <dt className="text-fg-muted">Target</dt>
            <dd className="m-0 min-w-0 [overflow-wrap:anywhere] font-mono text-fg">
              {request.target}
            </dd>
          </dl>

          <p className="m-0 [overflow-wrap:anywhere] font-mono text-xs text-fg-muted">
            Session: {formatSessionBadge(request.session)} · {request.requestId}
          </p>

          <p className="m-0 break-words text-xs text-fg-muted">{request.rationale}</p>

          {hasCommandPreview ? (
            <pre className="m-0 overflow-x-auto whitespace-pre-wrap rounded-sm border border-line-subtle bg-canvas px-3 py-2 font-mono text-xs leading-relaxed text-fg">
              {renderCommandTokens(request.commandPreview ?? "")}
            </pre>
          ) : null}

          {resolution.status !== "pending" ? (
            <div
              data-chat-permission-outcome={resolution.status}
              className="flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5 border-t border-line-subtle pt-2 text-xs"
            >
              <span className={cn("font-medium", RESOLUTION_META[resolution.status].className)}>
                {RESOLUTION_META[resolution.status].label}
              </span>
              <span className="font-mono text-fg-muted">{resolution.decidedAt}</span>
            </div>
          ) : null}
        </div>

        <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-line-subtle pt-2">
          <Button
            variant="ghost"
            size="sm"
            data-chat-permission-dismiss
            disabled={!isPending}
            onClick={() => onDecide(request.requestId, "dismiss")}
          >
            Dismiss
          </Button>
          <Button
            variant="outline"
            size="sm"
            data-chat-permission-deny
            disabled={!isPending}
            onClick={() => onDecide(request.requestId, "deny")}
          >
            Deny
          </Button>
          <Button
            variant="default"
            size="sm"
            data-chat-permission-allow
            disabled={!isPending}
            onClick={() => onDecide(request.requestId, "allow_once")}
          >
            Allow once
          </Button>
        </div>
      </section>
    </SecuritySurface>
  );
}
