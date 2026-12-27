import { ChevronDown, ChevronRight, GitBranch, GitPullRequest, Home } from "lucide-react";
import type { KeyboardEvent, RefObject } from "react";
import { cn } from "../../design-system/cn";
import { TruncatedLabel } from "../../design-system/primitives";
import {
  type ExecutionHost,
  type RepositoryGroup,
  type SessionKey,
  sessionKeyEquals,
  sessionKeyToken,
  type WorktreeRecord,
} from "./model";
import { HostIssueBadge, SessionStatusCue } from "./WorktreeStatusBadges";

function repositoryMonogram(name: string): string {
  const parts = name
    .split(/[-_\s]+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.length >= 2) {
    return `${parts[0]?.[0] ?? ""}${parts[1]?.[0] ?? ""}`.toUpperCase();
  }
  return name.slice(0, 2).toUpperCase();
}

function worktreeHeaderTime(worktree: WorktreeRecord): string {
  const target = worktree.sessions.find((s) => s.activity === "running") ?? worktree.sessions[0];
  return target?.shortUpdatedLabel ?? target?.updatedLabel ?? "";
}

function formatDivergence(ahead: number, behind: number): string {
  if (ahead > 0 && behind > 0) return `+${ahead}/-${behind}`;
  if (ahead > 0) return `+${ahead}`;
  return `-${behind}`;
}

function agentCountLabel(count: number): string {
  return count === 1 ? "1 agent" : `${count} agents`;
}

type WorktreeCardProps = {
  worktree: WorktreeRecord;
  host: ExecutionHost | undefined;
  selection: SessionKey | null;
  isCompact: boolean;
  isFiltered: boolean;
  isAgentsCollapsed: boolean;
  tabStopToken: string | null;
  rowRefs: RefObject<Map<string, HTMLButtonElement>>;
  onToggleWorktreeAgents: (worktreeId: string) => void;
  onSelectSession: (key: SessionKey) => void;
  onFocusToken: (token: string) => void;
  onRowKeyDown: (event: KeyboardEvent<HTMLButtonElement>, currentKey: SessionKey) => void;
};

function WorktreeCard({
  worktree,
  host,
  selection,
  isCompact,
  isFiltered,
  isAgentsCollapsed,
  tabStopToken,
  rowRefs,
  onToggleWorktreeAgents,
  onSelectSession,
  onFocusToken,
  onRowKeyDown,
}: WorktreeCardProps) {
  const hasDivergence = worktree.ahead > 0 || worktree.behind > 0;
  const isHostIssue = !host || host.connection.kind !== "connected";
  const showBranchSubtitle = worktree.branch !== worktree.name;
  const headerTime = worktreeHeaderTime(worktree);
  const isCardActive =
    selection !== null &&
    worktree.sessions.some((session) =>
      sessionKeyEquals(selection, { worktreeId: worktree.id, sessionId: session.id }),
    );
  const showSessions = !isCardActive || isFiltered || !isAgentsCollapsed;

  return (
    <div
      className={cn(
        "rounded-lg border transition-colors",
        isCompact ? "px-2 py-1.5" : "px-2 py-2",
        isCardActive
          ? "border-line-divider bg-sidebar-worktree-active"
          : "border-transparent bg-transparent hover:bg-sidebar-worktree-accent",
      )}
    >
      <div className="flex min-w-0 items-center gap-1.5">
        <GitBranch className="size-3.5 shrink-0 text-fg-muted" aria-hidden="true" />
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <TruncatedLabel
            text={worktree.name}
            className={cn(
              "min-w-0 text-sm leading-5 text-fg",
              isCardActive ? "font-semibold" : "font-medium",
            )}
          />
          {worktree.isPrimary && (
            <Home
              className="size-3 shrink-0 text-fg-muted"
              aria-label="Primary worktree"
              role="img"
            />
          )}
        </div>
        {hasDivergence && (
          <span className="inline-flex shrink-0 items-center gap-0.5 font-mono text-xs text-fg-muted tabular-nums">
            <GitPullRequest className="size-3 shrink-0" aria-hidden="true" />
            <span>{formatDivergence(worktree.ahead, worktree.behind)}</span>
          </span>
        )}
        {headerTime.length > 0 && (
          <span className="shrink-0 text-xs text-fg-muted tabular-nums">{headerTime}</span>
        )}
      </div>

      {showBranchSubtitle && (
        <div className="mt-0.5 flex min-w-0 items-center pl-5">
          <TruncatedLabel
            text={worktree.branch}
            className="min-w-0 flex-1 font-mono text-xs text-fg-muted"
          />
        </div>
      )}

      {isHostIssue && (
        <div className="mt-1 flex min-w-0 items-center pl-5">
          <HostIssueBadge host={host} />
        </div>
      )}

      {isCardActive && (
        <button
          type="button"
          disabled={isFiltered}
          aria-expanded={showSessions}
          title={isFiltered ? "Expanded while filter is active" : undefined}
          onClick={() => {
            if (!isFiltered) onToggleWorktreeAgents(worktree.id);
          }}
          className={cn(
            "mt-1 flex h-6 w-full items-center gap-1 rounded-sm px-1 text-left text-xs text-fg-muted transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-inset",
            isFiltered
              ? "cursor-not-allowed opacity-70"
              : "cursor-pointer hover:bg-sidebar-worktree-accent hover:text-fg",
          )}
        >
          <span>{agentCountLabel(worktree.sessions.length)}</span>
          {showSessions ? (
            <ChevronDown className="size-3 shrink-0" aria-hidden="true" />
          ) : (
            <ChevronRight className="size-3 shrink-0" aria-hidden="true" />
          )}
        </button>
      )}

      {showSessions && (
        <div className={cn("mt-0.5 flex flex-col gap-0.5", !isCardActive && "pl-2")}>
          {worktree.sessions.map((session) => {
            const key: SessionKey = { worktreeId: worktree.id, sessionId: session.id };
            const token = sessionKeyToken(key);
            const isActive = selection !== null && sessionKeyEquals(selection, key);
            const timestamp = session.shortUpdatedLabel ?? session.updatedLabel;
            return (
              <button
                key={token}
                ref={(node) => {
                  if (node) rowRefs.current.set(token, node);
                  else rowRefs.current.delete(token);
                }}
                type="button"
                data-slot="session-row"
                data-worktree-id={worktree.id}
                data-session-id={session.id}
                data-active={isActive ? "true" : "false"}
                aria-current={isActive ? "true" : undefined}
                tabIndex={tabStopToken === token ? 0 : -1}
                onFocus={() => onFocusToken(token)}
                onClick={() => onSelectSession(key)}
                onKeyDown={(event) => onRowKeyDown(event, key)}
                className={cn(
                  "flex min-h-7 w-full cursor-pointer items-center gap-1.5 rounded-sm px-1.5 py-1 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-inset",
                  isActive
                    ? "bg-sidebar-session-active text-fg"
                    : isCardActive
                      ? "bg-transparent text-fg hover:bg-sidebar-worktree-accent"
                      : "bg-transparent text-fg hover:bg-sidebar-worktree-active",
                )}
              >
                <SessionStatusCue
                  activity={session.activity}
                  hostConnection={host?.connection}
                  isActive={isActive}
                />
                <TruncatedLabel
                  text={session.title}
                  className={cn(
                    "min-w-0 flex-1 text-xs text-fg",
                    isActive ? "font-medium" : "font-normal",
                  )}
                />
                {!isHostIssue && session.modelLabel && (
                  <span
                    className={cn(
                      "max-w-28 shrink-0 truncate font-mono text-xs",
                      isActive ? "text-fg" : "text-fg-muted",
                    )}
                  >
                    {session.modelLabel}
                  </span>
                )}
                <span
                  className={cn(
                    "shrink-0 text-xs tabular-nums",
                    isActive ? "text-fg" : "text-fg-muted",
                  )}
                >
                  {timestamp}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

export type WorktreeGroupSectionProps = {
  repository: RepositoryGroup;
  worktrees: readonly WorktreeRecord[];
  hosts: Readonly<Record<string, ExecutionHost>>;
  selection: SessionKey | null;
  isCollapsed: boolean;
  collapsedWorktreeIds?: ReadonlySet<string>;
  isCompact: boolean;
  isFiltered?: boolean;
  tabStopToken: string | null;
  rowRefs: RefObject<Map<string, HTMLButtonElement>>;
  onToggleRepo: (repoId: string) => void;
  onToggleWorktreeAgents?: (worktreeId: string) => void;
  onSelectSession: (key: SessionKey) => void;
  onFocusToken: (token: string) => void;
  onRowKeyDown: (event: KeyboardEvent<HTMLButtonElement>, currentKey: SessionKey) => void;
};

export function WorktreeGroupSection({
  repository,
  worktrees,
  hosts,
  selection,
  isCollapsed,
  collapsedWorktreeIds,
  isCompact,
  isFiltered = false,
  tabStopToken,
  rowRefs,
  onToggleRepo,
  onToggleWorktreeAgents,
  onSelectSession,
  onFocusToken,
  onRowKeyDown,
}: WorktreeGroupSectionProps) {
  return (
    <div>
      <button
        type="button"
        aria-expanded={!isCollapsed}
        onClick={() => onToggleRepo(repository.id)}
        className="flex h-8 w-full cursor-pointer items-center gap-2 rounded-sm px-1.5 text-left transition-colors hover:bg-sidebar-worktree-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-inset"
      >
        <span
          aria-hidden="true"
          className="flex size-5 shrink-0 items-center justify-center rounded-xs border border-line-subtle bg-elevated text-xs font-semibold text-fg"
        >
          {repositoryMonogram(repository.name)}
        </span>
        <TruncatedLabel text={repository.name} className="flex-1 text-sm font-semibold text-fg" />
        {isCollapsed ? (
          <ChevronRight className="size-3.5 shrink-0 text-fg-muted" aria-hidden="true" />
        ) : (
          <ChevronDown className="size-3.5 shrink-0 text-fg-muted" aria-hidden="true" />
        )}
      </button>

      {!isCollapsed && worktrees.length === 0 && (
        <p className="px-8 py-1.5 text-xs text-fg-muted">No worktrees in this repository</p>
      )}

      {!isCollapsed && worktrees.length > 0 && (
        <div className="mt-1 flex flex-col gap-1">
          {worktrees.map((worktree) => (
            <WorktreeCard
              key={worktree.id}
              worktree={worktree}
              host={hosts[worktree.hostId]}
              selection={selection}
              isCompact={isCompact}
              isFiltered={isFiltered}
              isAgentsCollapsed={collapsedWorktreeIds?.has(worktree.id) ?? false}
              tabStopToken={tabStopToken}
              rowRefs={rowRefs}
              onToggleWorktreeAgents={(worktreeId) => onToggleWorktreeAgents?.(worktreeId)}
              onSelectSession={onSelectSession}
              onFocusToken={onFocusToken}
              onRowKeyDown={onRowKeyDown}
            />
          ))}
        </div>
      )}
    </div>
  );
}
