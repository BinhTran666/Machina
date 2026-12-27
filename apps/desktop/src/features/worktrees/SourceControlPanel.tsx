import {
  Check,
  ChevronDown,
  GitBranch,
  ListTree,
  MoreHorizontal,
  RefreshCw,
  Search,
  TriangleAlert,
} from "lucide-react";
import { cn } from "../../design-system/cn";
import { DelayedLoadingStatus, TruncatedLabel } from "../../design-system/primitives";
import { formatHostStatusLabel, type ResolvedSelection } from "./model";
import { SourceControlFileList } from "./SourceControlFileList";

export type SourceControlPanelProps = {
  resolved: ResolvedSelection;
  loadingDelayMs?: number;
  showLoadingSpinner?: boolean;
  className?: string;
};

const HEADER_ACTIONS = [
  { id: "search", label: "Filter changed files (unavailable in preview)", Icon: Search },
  { id: "tree", label: "Toggle tree view (unavailable in preview)", Icon: ListTree },
  {
    id: "more",
    label: "More source control actions (unavailable in preview)",
    Icon: MoreHorizontal,
  },
] as const;

function formatSummaryTitle(fileCount: number): string {
  if (fileCount === 0) return "No changes";
  return fileCount === 1 ? "1 changed file" : `${fileCount} changed files`;
}

export function SourceControlPanel({
  resolved,
  loadingDelayMs = 200,
  showLoadingSpinner = true,
  className,
}: SourceControlPanelProps) {
  const files = resolved.kind === "ready" ? resolved.worktree.changedFiles : [];
  const totalAdd = files.reduce((sum, file) => sum + file.additions, 0);
  const totalDel = files.reduce((sum, file) => sum + file.deletions, 0);

  return (
    <section
      data-slot="source-control-panel"
      data-sc-kind={resolved.kind}
      aria-label="Source control"
      className={cn("flex min-h-0 flex-1 flex-col bg-sidebar-standard text-fg", className)}
    >
      <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden">
        {resolved.kind === "loading" && (
          <div className="flex items-center justify-center p-6 text-center">
            {showLoadingSpinner ? (
              <DelayedLoadingStatus active delayMs={loadingDelayMs} label={resolved.label} />
            ) : (
              <p className="text-xs text-fg-muted">Loading source control…</p>
            )}
          </div>
        )}

        {resolved.kind === "none" && (
          <div className="flex flex-col gap-1.5 px-4 py-8 text-center">
            <p className="text-xs font-medium text-fg">No workspace selected</p>
            <p className="text-xs text-fg-muted">
              Select a worktree session to view branch status and changes.
            </p>
          </div>
        )}

        {resolved.kind === "host-unavailable" && (
          <div className="px-3 py-3">
            <div className="flex flex-col gap-2 rounded-lg border border-line-subtle bg-elevated p-3">
              <div
                className={cn(
                  "flex items-center gap-1.5 text-xs font-medium",
                  resolved.host.connection.kind === "reconnecting" ? "text-warning" : "text-error",
                )}
              >
                {resolved.host.connection.kind === "reconnecting" ? (
                  <RefreshCw className="size-3.5 shrink-0" aria-hidden="true" />
                ) : (
                  <TriangleAlert className="size-3.5 shrink-0" aria-hidden="true" />
                )}
                <span>{formatHostStatusLabel(resolved.host.connection)}</span>
              </div>
              <p className="text-xs text-fg-muted">
                Source control status is paused until {resolved.host.label} reconnects.
              </p>
              {resolved.host.connection.kind === "unavailable" && (
                <dl className="flex flex-col gap-1 border-t border-line-subtle pt-2 text-xs">
                  <div className="grid grid-cols-[4.5rem_1fr] gap-2">
                    <dt className="text-fg-muted">Reason</dt>
                    <dd className="min-w-0 text-fg">{resolved.host.connection.reason}</dd>
                  </div>
                  <div className="grid grid-cols-[4.5rem_1fr] gap-2">
                    <dt className="text-fg-muted">Last seen</dt>
                    <dd className="min-w-0 text-fg">{resolved.host.connection.lastSeenLabel}</dd>
                  </div>
                </dl>
              )}
              {resolved.host.connection.kind === "reconnecting" && (
                <p className="border-t border-line-subtle pt-2 text-xs text-fg-muted tabular-nums">
                  Attempt {resolved.host.connection.attempt}
                </p>
              )}
            </div>
          </div>
        )}

        {resolved.kind === "ready" && (
          <div className="flex flex-col">
            <div className="flex items-center justify-between gap-2 px-3 pt-3 pb-2">
              <button
                type="button"
                disabled
                title="Branch switcher unavailable in preview"
                className="inline-flex h-7 min-w-0 flex-1 cursor-not-allowed items-center gap-1.5 rounded-md bg-transparent px-1 text-left text-xs text-fg-muted opacity-55"
              >
                <GitBranch className="size-3.5 shrink-0 text-fg-muted" aria-hidden="true" />
                <TruncatedLabel
                  text={resolved.worktree.branch}
                  className="min-w-0 truncate font-mono text-xs font-medium text-fg"
                />
                <ChevronDown className="size-3.5 shrink-0 text-fg-muted" aria-hidden="true" />
              </button>
              <button
                type="button"
                disabled
                title="Create PR unavailable in preview"
                className="inline-flex h-7 shrink-0 cursor-not-allowed items-center rounded-md border border-line-subtle bg-elevated px-3 text-xs font-medium text-fg-muted opacity-55"
              >
                Create PR
              </button>
            </div>

            <div className="px-3 py-2.5">
              <div className="flex items-baseline justify-between gap-2">
                <h3 className="text-sm font-semibold text-fg">
                  {formatSummaryTitle(files.length)}
                </h3>
                {files.length > 0 && (
                  <span className="shrink-0 font-mono text-xs tabular-nums">
                    <span className="text-diff-add-fg">+{totalAdd}</span>{" "}
                    <span className="text-diff-del-fg">-{totalDel}</span>
                  </span>
                )}
              </div>
              <p className="mt-0.5 text-xs text-fg-muted tabular-nums">
                {files.length === 0
                  ? resolved.worktree.ahead === 0 && resolved.worktree.behind === 0
                    ? `Nothing ahead of origin/${resolved.worktree.baseBranch}`
                    : `+${resolved.worktree.ahead} / -${resolved.worktree.behind} vs origin/${resolved.worktree.baseBranch}`
                  : `+${resolved.worktree.ahead} / -${resolved.worktree.behind} · ${resolved.worktree.baseBranch}`}
              </p>
            </div>

            <div className="px-3 pb-3">
              <div className="flex h-8 w-full overflow-hidden rounded-md border border-line-subtle bg-elevated opacity-65">
                <button
                  type="button"
                  disabled
                  title="Commit unavailable in preview"
                  className="flex flex-1 cursor-not-allowed items-center justify-center gap-1.5 px-3 text-xs font-medium text-fg"
                >
                  <Check className="size-3.5 shrink-0" aria-hidden="true" />
                  <span>Commit</span>
                </button>
                <div className="w-px shrink-0 bg-line-subtle" aria-hidden="true" />
                <button
                  type="button"
                  disabled
                  aria-label="More commit actions (unavailable in preview)"
                  title="More commit actions unavailable in preview"
                  className="flex w-8 shrink-0 cursor-not-allowed items-center justify-center text-fg-muted"
                >
                  <ChevronDown className="size-3.5 shrink-0" aria-hidden="true" />
                </button>
              </div>
            </div>

            <div className="flex items-center justify-between gap-2 border-t border-line-subtle px-3 py-2 text-xs">
              <button
                type="button"
                disabled
                title="Changes filter unavailable in preview"
                className="inline-flex min-w-0 cursor-not-allowed items-center gap-1.5 text-xs font-medium text-fg"
              >
                <ChevronDown className="size-3.5 shrink-0 text-fg-muted" aria-hidden="true" />
                <span>All changes</span>
                <span className="text-fg-muted tabular-nums">{files.length}</span>
              </button>
              <div className="flex shrink-0 items-center gap-0.5">
                {HEADER_ACTIONS.map(({ id, label, Icon }) => (
                  <button
                    key={id}
                    type="button"
                    disabled
                    aria-label={label}
                    title={label}
                    className="inline-flex size-6 cursor-not-allowed items-center justify-center rounded-sm text-fg-muted opacity-60"
                  >
                    <Icon className="size-3.5" aria-hidden="true" />
                  </button>
                ))}
              </div>
            </div>

            {files.length > 0 && <SourceControlFileList files={files} />}
          </div>
        )}
      </div>
    </section>
  );
}
