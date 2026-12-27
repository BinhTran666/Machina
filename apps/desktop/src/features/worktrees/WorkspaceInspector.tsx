import {
  Activity,
  Circle,
  CircleAlert,
  Clock,
  Eye,
  FileText,
  GitBranch,
  type LucideIcon,
  RefreshCw,
  TriangleAlert,
  X,
} from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "../../design-system/cn";
import { Button, DelayedLoadingStatus, TruncatedLabel } from "../../design-system/primitives";
import {
  activityTextLabel,
  type ChangedFileEntry,
  changeCountLabel,
  formatHostStatusLabel,
  type ResolvedSelection,
  type SessionActivity,
} from "./model";

export type WorkspaceInspectorProps = {
  resolved: ResolvedSelection;
  density?: "compact" | "comfortable";
  loadingDelayMs?: number;
  showLoadingSpinner?: boolean;
  hideHeader?: boolean;
  onClose?: () => void;
  className?: string;
};

function DetailRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[5.5rem_1fr] items-start gap-2">
      <dt className="whitespace-nowrap text-xs text-fg-muted">{label}</dt>
      <dd className="min-w-0 text-xs text-fg">{children}</dd>
    </div>
  );
}

function StackedDetailRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <dt className="text-xs text-fg-muted">{label}</dt>
      <dd className="min-w-0 text-xs text-fg">{children}</dd>
    </div>
  );
}

function splitFilePath(fullPath: string): { readonly dir: string; readonly name: string } {
  const slashIndex = fullPath.lastIndexOf("/");
  if (slashIndex === -1) return { dir: "", name: fullPath };
  return { dir: fullPath.slice(0, slashIndex), name: fullPath.slice(slashIndex + 1) };
}

const ACTIVITY_META: Readonly<Record<SessionActivity, { Icon: LucideIcon; className: string }>> = {
  running: { Icon: Activity, className: "font-medium text-positive" },
  waiting: { Icon: Clock, className: "font-medium text-warning" },
  "needs-review": { Icon: Eye, className: "font-medium text-info" },
  error: { Icon: CircleAlert, className: "font-medium text-error" },
  idle: { Icon: Circle, className: "text-fg-muted" },
};

const FILE_STATUS_META: Readonly<
  Record<ChangedFileEntry["status"], { label: string; code: string; className: string }>
> = {
  added: { label: "Added", code: "A", className: "text-diff-add-fg" },
  modified: { label: "Modified", code: "M", className: "text-git-modified" },
  deleted: { label: "Deleted", code: "D", className: "text-diff-del-fg" },
};

function ActivityBadge({ activity }: { activity: SessionActivity }) {
  const { Icon, className } = ACTIVITY_META[activity];
  return (
    <span className={cn("inline-flex items-center gap-1", className)}>
      <Icon
        className={activity === "idle" ? "size-3 shrink-0" : "size-3.5 shrink-0"}
        aria-hidden="true"
      />
      <span>{activityTextLabel(activity)}</span>
    </span>
  );
}

function SectionHeading({ children }: { children: string }) {
  return (
    <h3 className="text-xs font-semibold uppercase tracking-wider text-fg-muted">{children}</h3>
  );
}

export function WorkspaceInspector({
  resolved,
  density = "compact",
  loadingDelayMs = 200,
  showLoadingSpinner = true,
  hideHeader = false,
  onClose,
  className,
}: WorkspaceInspectorProps) {
  const isCompact = density === "compact";
  const sectionClass = cn(
    "flex flex-col border-b border-line-subtle",
    isCompact ? "gap-2 px-3 py-3" : "gap-2.5 px-3.5 py-3.5",
  );
  const lastSectionClass = cn(
    "flex flex-col",
    isCompact ? "gap-2 px-3 py-3" : "gap-2.5 px-3.5 py-3.5",
  );
  const totalAdditions =
    resolved.kind === "ready"
      ? resolved.worktree.changedFiles.reduce((sum, file) => sum + file.additions, 0)
      : 0;
  const totalDeletions =
    resolved.kind === "ready"
      ? resolved.worktree.changedFiles.reduce((sum, file) => sum + file.deletions, 0)
      : 0;

  return (
    <section
      data-slot="workspace-inspector"
      data-inspector-kind={resolved.kind}
      aria-label="Workspace inspector"
      className={cn("flex min-h-0 flex-1 flex-col bg-sidebar-standard text-fg", className)}
    >
      {!hideHeader && (
        <header className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-line-subtle px-3">
          <h2 className="text-xs font-semibold text-fg">Inspector</h2>
          <div className="flex shrink-0 items-center gap-1.5">
            {resolved.kind === "host-unavailable" ? (
              <span
                className={cn(
                  "inline-flex shrink-0 items-center gap-1 text-xs font-medium",
                  resolved.host.connection.kind === "reconnecting" ? "text-warning" : "text-error",
                )}
              >
                {resolved.host.connection.kind === "reconnecting" ? (
                  <RefreshCw className="size-3 shrink-0" aria-hidden="true" />
                ) : (
                  <TriangleAlert className="size-3 shrink-0" aria-hidden="true" />
                )}
                <span>{formatHostStatusLabel(resolved.host.connection)}</span>
              </span>
            ) : (
              <span className="shrink-0 text-xs text-fg-muted">
                {resolved.kind === "loading" ? "Loading…" : "Read-only"}
              </span>
            )}
            {onClose ? (
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label="Close inspector"
                title="Close inspector (Esc)"
                onClick={onClose}
              >
                <X />
              </Button>
            ) : null}
          </div>
        </header>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden">
        {resolved.kind === "loading" && (
          <div className="flex items-center justify-center p-6 text-center">
            {showLoadingSpinner ? (
              <DelayedLoadingStatus active delayMs={loadingDelayMs} label={resolved.label} />
            ) : (
              <p className="text-xs text-fg-muted">Waiting for workspace…</p>
            )}
          </div>
        )}

        {resolved.kind === "none" && (
          <div className="flex flex-col gap-1.5 px-4 py-8 text-center">
            <p className="text-xs font-medium text-fg">No workspace selected</p>
            <p className="text-xs text-fg-muted">
              Select a worktree session to inspect its branch, host, and changes.
            </p>
          </div>
        )}

        {resolved.kind === "host-unavailable" && (
          <>
            <div className={sectionClass}>
              <div className="rounded-lg bg-elevated p-3 text-xs text-fg-muted">
                Details are paused until the execution host reconnects.
              </div>
              <dl className={cn("flex flex-col", isCompact ? "gap-1.5" : "gap-2")}>
                <DetailRow label="Repository">{resolved.repository.name}</DetailRow>
                <DetailRow label="Worktree ID">
                  <span className="font-mono">{resolved.worktree.id}</span>
                </DetailRow>
                <StackedDetailRow label="Branch">
                  <TruncatedLabel text={resolved.worktree.branch} className="font-mono text-xs" />
                </StackedDetailRow>
              </dl>
            </div>
            <div className={lastSectionClass}>
              <SectionHeading>Execution Host</SectionHeading>
              <dl className={cn("flex flex-col", isCompact ? "gap-1.5" : "gap-2")}>
                <DetailRow label="Host">{resolved.host.label}</DetailRow>
                <DetailRow label="Detail">{resolved.host.detail}</DetailRow>
                <DetailRow label="Status">
                  <span
                    className={cn(
                      "font-medium",
                      resolved.host.connection.kind === "reconnecting"
                        ? "text-warning"
                        : "text-error",
                    )}
                  >
                    {formatHostStatusLabel(resolved.host.connection)}
                  </span>
                </DetailRow>
                {resolved.host.connection.kind === "unavailable" && (
                  <>
                    <DetailRow label="Reason">{resolved.host.connection.reason}</DetailRow>
                    <DetailRow label="Last seen">
                      {resolved.host.connection.lastSeenLabel}
                    </DetailRow>
                  </>
                )}
                {resolved.host.connection.kind === "reconnecting" && (
                  <DetailRow label="Attempt">
                    <span className="tabular-nums">Attempt {resolved.host.connection.attempt}</span>
                  </DetailRow>
                )}
              </dl>
            </div>
          </>
        )}

        {resolved.kind === "ready" && (
          <>
            <div className={sectionClass}>
              <div className="flex min-w-0 items-center gap-1.5">
                <GitBranch className="size-3.5 shrink-0 text-fg-muted" aria-hidden="true" />
                <TruncatedLabel
                  text={resolved.worktree.branch}
                  className="flex-1 font-mono text-xs font-medium text-fg"
                />
              </div>
              <div className="flex min-w-0 items-center justify-between gap-2 text-xs tabular-nums">
                <span className="min-w-0 truncate font-mono text-fg-muted">
                  +{resolved.worktree.ahead} / -{resolved.worktree.behind} ·{" "}
                  {resolved.worktree.baseBranch}
                </span>
                <span className="shrink-0 font-mono">
                  <span className="text-diff-add-fg">+{totalAdditions}</span>{" "}
                  <span className="text-diff-del-fg">-{totalDeletions}</span>
                </span>
              </div>
            </div>

            <div className={sectionClass}>
              <div className="flex items-center justify-between gap-2">
                <SectionHeading>Files</SectionHeading>
                <span className="text-xs text-fg-muted tabular-nums">
                  {resolved.worktree.changedFiles.length}
                </span>
              </div>

              {resolved.worktree.changedFiles.length === 0 ? (
                <p className="text-xs text-fg-muted">
                  {changeCountLabel(resolved.worktree.changedFiles)}
                </p>
              ) : (
                <ul className="flex flex-col gap-0.5">
                  {resolved.worktree.changedFiles.map((file) => {
                    const { dir, name } = splitFilePath(file.path);
                    const statusMeta = FILE_STATUS_META[file.status];
                    return (
                      <li
                        key={file.path}
                        className="flex min-w-0 flex-col gap-0.5 rounded-sm px-2 py-1 transition-colors hover:bg-elevated"
                      >
                        <div className="flex min-w-0 items-center gap-1.5">
                          <FileText
                            className={cn("size-3.5 shrink-0", statusMeta.className)}
                            aria-hidden="true"
                          />
                          <TruncatedLabel
                            text={name}
                            className="flex-1 text-xs font-medium text-fg"
                          />
                          <span className="shrink-0 font-mono text-xs tabular-nums">
                            <span className="text-diff-add-fg">+{file.additions}</span>{" "}
                            <span className="text-diff-del-fg">-{file.deletions}</span>
                          </span>
                          <span
                            aria-label={statusMeta.label}
                            title={statusMeta.label}
                            className={cn(
                              "w-4 shrink-0 text-center font-mono text-xs font-semibold",
                              statusMeta.className,
                            )}
                          >
                            {statusMeta.code}
                          </span>
                        </div>
                        {dir ? (
                          <TruncatedLabel text={dir} className="pl-5 text-xs text-fg-muted" />
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>

            <div className={sectionClass}>
              <SectionHeading>Identity</SectionHeading>
              <dl className={cn("flex flex-col", isCompact ? "gap-1.5" : "gap-2")}>
                <DetailRow label="Worktree ID">
                  <span className="font-mono">{resolved.worktree.id}</span>
                </DetailRow>
                <DetailRow label="Session ID">
                  <span className="font-mono">{resolved.session.id}</span>
                </DetailRow>
                <DetailRow label="Repository">{resolved.repository.name}</DetailRow>
                <DetailRow label="Composite key">
                  <span className="font-mono">
                    {resolved.worktree.id}/{resolved.session.id}
                  </span>
                </DetailRow>
                <StackedDetailRow label="Path">
                  <TruncatedLabel
                    text={resolved.worktree.path}
                    className="font-mono text-xs text-fg-muted"
                  />
                </StackedDetailRow>
              </dl>
            </div>

            <div className={sectionClass}>
              <SectionHeading>Execution Host</SectionHeading>
              <dl className={cn("flex flex-col", isCompact ? "gap-1.5" : "gap-2")}>
                <DetailRow label="Host">{resolved.host.label}</DetailRow>
                <DetailRow label="Detail">{resolved.host.detail}</DetailRow>
                <DetailRow label="Status">
                  <span className="font-medium text-positive">
                    {formatHostStatusLabel(resolved.host.connection)}
                  </span>
                </DetailRow>
                {resolved.host.connection.kind === "connected" && (
                  <DetailRow label="Latency">
                    <span className="font-mono tabular-nums">
                      {resolved.host.connection.latencyMs} ms
                    </span>
                  </DetailRow>
                )}
              </dl>
            </div>

            <div className={lastSectionClass}>
              <SectionHeading>Session</SectionHeading>
              <dl className={cn("flex flex-col", isCompact ? "gap-1.5" : "gap-2")}>
                <DetailRow label="Title">{resolved.session.title}</DetailRow>
                <DetailRow label="Activity">
                  <ActivityBadge activity={resolved.session.activity} />
                </DetailRow>
                <DetailRow label="Runtime">{resolved.session.runtimeLabel}</DetailRow>
                <DetailRow label="Updated">
                  <span className="tabular-nums">{resolved.session.updatedLabel}</span>
                </DetailRow>
                <DetailRow label="Summary">
                  <p className="text-fg-muted">{resolved.session.summary}</p>
                </DetailRow>
              </dl>
            </div>
          </>
        )}
      </div>
    </section>
  );
}
