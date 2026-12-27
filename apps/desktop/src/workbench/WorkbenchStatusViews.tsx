import { RotateCw, WifiOff } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useEffect, useRef } from "react";
import { cn } from "../design-system/cn";
import { Button, DelayedLoadingStatus } from "../design-system/primitives";

const FOCUSABLE_SELECTOR = [
  "button:not([disabled])",
  "input:not([disabled])",
  "textarea:not([disabled])",
  "select:not([disabled])",
  "a[href]",
  '[tabindex]:not([tabindex="-1"])',
].join(",");

export function CenterUnavailableState({
  hostLabel,
  hostDetail,
  reason,
  lastSeenLabel,
  reconnecting,
  onRetry,
}: {
  readonly hostLabel: string;
  readonly hostDetail: string;
  readonly reason: string;
  readonly lastSeenLabel: string;
  readonly reconnecting: boolean;
  readonly onRetry: (() => void) | undefined;
}) {
  return (
    <div
      data-slot="workbench-host-unavailable"
      className="flex min-h-full flex-col items-center justify-center p-6 text-fg"
    >
      <div className="flex w-full max-w-md flex-col gap-3 rounded-lg border border-line-subtle bg-surface p-5">
        <div className="flex items-center gap-2 text-error">
          <WifiOff className="size-4 shrink-0" aria-hidden="true" />
          <h2 className="text-sm font-semibold text-fg">
            {reconnecting ? "Reconnecting to execution host…" : "Execution host unavailable"}
          </h2>
        </div>
        <p className="text-xs text-fg-muted">
          Session output and workspace details are paused until{" "}
          <span className="font-medium text-fg">{hostLabel}</span> responds again.
        </p>
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5 rounded-md bg-elevated p-3 text-xs">
          <dt className="text-fg-muted">Host</dt>
          <dd className="m-0 font-medium text-fg break-words">{hostLabel}</dd>
          <dt className="text-fg-muted">Detail</dt>
          <dd className="m-0 text-fg break-words">{hostDetail}</dd>
          <dt className="text-fg-muted">Reason</dt>
          <dd className="m-0 text-fg break-words">{reason}</dd>
          <dt className="text-fg-muted">Last seen</dt>
          <dd className="m-0 text-fg">{lastSeenLabel}</dd>
        </dl>
        {reconnecting ? (
          <DelayedLoadingStatus active delayMs={0} label="Attempting reconnection…" />
        ) : null}
        {onRetry ? (
          <div className="flex items-center justify-end gap-2 pt-1">
            <Button variant="default" size="sm" disabled={reconnecting} onClick={onRetry}>
              <RotateCw className={reconnecting ? "animate-spin" : undefined} aria-hidden="true" />
              {reconnecting ? "Reconnecting…" : "Retry connection"}
            </Button>
          </div>
        ) : null}
      </div>
    </div>
  );
}

export function CenterLoadingState({
  label,
  delayMs,
}: {
  readonly label: string;
  readonly delayMs: number;
}) {
  return (
    <div
      data-slot="workbench-loading-state"
      className="flex min-h-full items-center justify-center p-6"
    >
      <DelayedLoadingStatus active delayMs={delayMs} label={label} />
    </div>
  );
}

export function CenterEmptyState() {
  return (
    <div
      data-slot="workbench-empty-state"
      className="flex min-h-full flex-col items-center justify-center gap-2 p-6 text-center"
    >
      <h2 className="text-sm font-semibold text-fg">No workspace selected</h2>
      <p className="max-w-sm text-xs text-fg-muted">
        Choose a worktree session from the navigator to open its workspace details and session view.
      </p>
    </div>
  );
}

export function OverlayDrawer({
  side,
  ariaLabel,
  dataSlot,
  children,
}: {
  readonly side: "left" | "right";
  readonly ariaLabel: string;
  readonly dataSlot: string;
  readonly children: ReactNode;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (dialog && !dialog.contains(document.activeElement)) {
      dialog.focus();
    }
    return () => {
      if (opener && opener.isConnected) {
        opener.focus();
      }
    };
  }, []);

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Tab") return;
    const dialog = dialogRef.current;
    if (!dialog) return;
    const focusable = Array.from(dialog.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
      (el) => el.tabIndex >= 0 && el.getClientRects().length > 0,
    );
    if (focusable.length === 0) {
      event.preventDefault();
      dialog.focus();
      return;
    }
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (!first || !last) return;
    const active = document.activeElement;
    if (event.shiftKey) {
      if (active === first || active === dialog || !dialog.contains(active)) {
        event.preventDefault();
        last.focus();
      }
      return;
    }
    if (active === last || !dialog.contains(active)) {
      event.preventDefault();
      first.focus();
    }
  };

  const positionClass =
    side === "left"
      ? "left-0 rounded-r-lg border-r border-line-divider bg-sidebar-worktree"
      : "right-0 rounded-l-lg border-l border-line-divider bg-sidebar-standard";

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label={ariaLabel}
      tabIndex={-1}
      data-slot={dataSlot}
      onKeyDown={handleKeyDown}
      className={cn(
        "absolute inset-y-0 z-20 flex w-72 max-w-[85%] flex-col overflow-hidden shadow-floating focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-inset",
        positionClass,
      )}
    >
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">{children}</div>
    </div>
  );
}
