import { GitBranch, RefreshCw, Terminal } from "lucide-react";
import { cn } from "../design-system/cn";
import { TruncatedLabel } from "../design-system/primitives";
import { changeCountLabel, type ResolvedSelection } from "../features/worktrees";

export type WorkbenchStatusBarProps = {
  resolved: ResolvedSelection;
  demoLabel?: string | null;
  className?: string;
};

function resolveHostMeta(resolved: ResolvedSelection): {
  readonly label: string;
  readonly dotClass: string;
  readonly statusText: string;
} | null {
  if (resolved.kind === "ready") {
    return {
      label: resolved.host.shortLabel,
      dotClass: "bg-positive",
      statusText: "Connected",
    };
  }
  if (resolved.kind === "host-unavailable") {
    const reconnecting = resolved.host.connection.kind === "reconnecting";
    return {
      label: resolved.host.shortLabel,
      dotClass: reconnecting ? "bg-warning" : "bg-error",
      statusText: reconnecting ? "Reconnecting…" : "Unavailable",
    };
  }
  return null;
}

export function WorkbenchStatusBar({
  resolved,
  demoLabel = "Demo simulation",
  className,
}: WorkbenchStatusBarProps) {
  const hostMeta = resolveHostMeta(resolved);
  const hasWorktree = resolved.kind === "ready" || resolved.kind === "host-unavailable";
  const sessionCount = hasWorktree ? resolved.worktree.sessions.length : 0;

  return (
    <footer
      data-slot="workbench-status-bar"
      className={cn(
        "@container flex h-6 w-full min-w-0 shrink-0 items-center justify-between gap-3 overflow-hidden border-t border-line-subtle bg-sidebar-standard px-3 text-xs text-fg-muted",
        className,
      )}
    >
      <div className="flex min-w-0 items-center gap-2.5 overflow-hidden">
        {demoLabel ? (
          <span
            data-slot="status-bar-demo-label"
            className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap"
          >
            <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-fg-muted" />
            <span>{demoLabel}</span>
          </span>
        ) : null}
        {hostMeta ? (
          <span
            data-slot="status-bar-host"
            className="inline-flex min-w-0 items-center gap-1.5 whitespace-nowrap"
          >
            <span
              aria-hidden="true"
              className={cn("size-1.5 shrink-0 rounded-full", hostMeta.dotClass)}
            />
            <span className="truncate">{`${hostMeta.label} · ${hostMeta.statusText}`}</span>
          </span>
        ) : resolved.kind === "loading" ? (
          <span className="truncate whitespace-nowrap">Syncing…</span>
        ) : null}
        {hasWorktree ? (
          <span className="hidden shrink-0 whitespace-nowrap tabular-nums @sm:inline">
            {`${sessionCount} ${sessionCount === 1 ? "session" : "sessions"}`}
          </span>
        ) : null}
      </div>

      <div className="hidden min-w-0 shrink-0 items-center gap-2.5 overflow-hidden @md:flex">
        {hasWorktree ? (
          <>
            <span className="inline-flex min-w-0 max-w-52 items-center gap-1 font-mono">
              <GitBranch className="size-3 shrink-0" aria-hidden="true" />
              <TruncatedLabel text={resolved.worktree.branch} />
            </span>
            <span className="shrink-0 whitespace-nowrap tabular-nums">
              {resolved.kind === "ready"
                ? changeCountLabel(resolved.worktree.changedFiles)
                : "Paused"}
            </span>
          </>
        ) : null}
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            disabled
            aria-label="Refresh workspace"
            title="Unavailable in preview"
            className="flex size-5 cursor-not-allowed items-center justify-center rounded-xs text-fg-muted opacity-70"
          >
            <RefreshCw className="size-3 shrink-0" aria-hidden="true" />
          </button>
          <button
            type="button"
            disabled
            aria-label="Open terminal"
            title="Unavailable in preview"
            className="flex size-5 cursor-not-allowed items-center justify-center rounded-xs text-fg-muted opacity-70"
          >
            <Terminal className="size-3 shrink-0" aria-hidden="true" />
          </button>
        </div>
      </div>
    </footer>
  );
}
