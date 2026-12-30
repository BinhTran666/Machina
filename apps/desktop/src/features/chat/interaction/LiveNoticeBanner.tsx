import { AlertCircle, AlertTriangle, Ban, RefreshCw, Slash } from "lucide-react";
import type { KeyboardEvent } from "react";
import { Button } from "../../../design-system/primitives";
import "./chat-interaction.css";
import type { LiveComposerNotice } from "./live-session-types";

export type LiveNoticeBannerProps = {
  readonly notice: Exclude<
    LiveComposerNotice,
    { readonly kind: "none" | "known_failure" | "uncertain_delivery" }
  >;
  readonly onResync?: (() => void) | undefined;
  readonly onDismissNotice: () => void;
};

export function StaleResyncBar({ onResync }: { readonly onResync: () => void }) {
  return (
    <div
      role="status"
      data-chat-stale-recovery
      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warning bg-elevated px-3 py-2 text-xs text-fg"
    >
      <div className="flex min-w-0 items-center gap-2">
        <AlertTriangle aria-hidden className="size-3.5 shrink-0 text-warning" />
        <span className="min-w-0 break-words text-fg-muted">
          Session out of sync. Resynchronize to continue.
        </span>
      </div>
      <Button variant="default" size="sm" data-chat-resync onClick={onResync}>
        <RefreshCw aria-hidden />
        Resync session
      </Button>
    </div>
  );
}

/** Displays live session stale, cancelled, failed, and unsupported notices. */
export function LiveNoticeBanner({ notice, onResync, onDismissNotice }: LiveNoticeBannerProps) {
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      onDismissNotice();
    }
  };

  if (notice.kind === "stale") {
    return (
      <div
        role="alert"
        data-chat-live-notice="stale"
        onKeyDown={handleKeyDown}
        className="rounded-lg border border-warning bg-elevated px-3 py-2.5 text-xs text-fg"
      >
        <div className="flex items-start gap-2">
          <AlertTriangle aria-hidden className="mt-0.5 size-3.5 shrink-0 text-warning" />
          <div className="min-w-0 flex-1">
            <p className="m-0 font-medium text-fg">Session out of sync</p>
            <p className="mt-1 mb-0 break-words text-fg-muted">{notice.reason}</p>
          </div>
        </div>
        <div className="mt-2.5 flex flex-wrap items-center gap-2">
          {notice.canResync && onResync ? (
            <Button variant="default" size="sm" data-chat-resync onClick={onResync}>
              <RefreshCw aria-hidden />
              Resync session
            </Button>
          ) : null}
          <Button variant="ghost" size="sm" onClick={onDismissNotice}>
            Dismiss
          </Button>
        </div>
      </div>
    );
  }

  if (notice.kind === "cancelled") {
    return (
      <div
        role="status"
        data-chat-live-notice="cancelled"
        onKeyDown={handleKeyDown}
        className="rounded-lg border border-line bg-elevated px-3 py-2.5 text-xs text-fg"
      >
        <div className="flex items-start gap-2">
          <Ban aria-hidden className="mt-0.5 size-3.5 shrink-0 text-fg-muted" />
          <div className="min-w-0 flex-1">
            <p className="m-0 font-medium text-fg">Turn cancelled</p>
            <p className="mt-1 mb-0 break-words text-fg-muted">{notice.reason}</p>
          </div>
        </div>
        <div className="mt-2 flex items-center gap-2">
          <Button variant="ghost" size="sm" onClick={onDismissNotice}>
            Dismiss
          </Button>
        </div>
      </div>
    );
  }

  if (notice.kind === "unsupported") {
    return (
      <div
        role="status"
        data-chat-live-notice="unsupported"
        onKeyDown={handleKeyDown}
        className="rounded-lg border border-line bg-elevated px-3 py-2.5 text-xs text-fg"
      >
        <div className="flex items-start gap-2">
          <Slash aria-hidden className="mt-0.5 size-3.5 shrink-0 text-fg-muted" />
          <div className="min-w-0 flex-1">
            <p className="m-0 font-medium text-fg">Action unavailable ({notice.action})</p>
            <p className="mt-1 mb-0 break-words text-fg-muted">{notice.reason}</p>
          </div>
        </div>
        <div className="mt-2 flex items-center gap-2">
          <Button variant="ghost" size="sm" onClick={onDismissNotice}>
            Dismiss
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div
      role="alert"
      data-chat-live-notice="session_failed"
      onKeyDown={handleKeyDown}
      className="rounded-lg border border-error bg-elevated px-3 py-2.5 text-xs text-fg"
    >
      <div className="flex items-start gap-2">
        <AlertCircle aria-hidden className="mt-0.5 size-3.5 shrink-0 text-error" />
        <div className="min-w-0 flex-1">
          <p className="m-0 font-medium text-fg">Session error ({notice.error})</p>
          <p className="mt-1 mb-0 break-words text-fg-muted">{notice.reason}</p>
        </div>
      </div>
      <div className="mt-2 flex items-center gap-2">
        <Button variant="ghost" size="sm" onClick={onDismissNotice}>
          Dismiss
        </Button>
      </div>
    </div>
  );
}
