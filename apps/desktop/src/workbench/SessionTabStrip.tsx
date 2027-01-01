import { MoreHorizontal, PanelLeft, PanelRight, Plus } from "lucide-react";
import { Fragment, type KeyboardEvent, useRef } from "react";
import { cn } from "../design-system/cn";
import { modKeyLabel } from "../design-system/platform-keys";
import { Button } from "../design-system/primitives";
import type { ResolvedSelection, SessionActivity, SessionKey } from "../features/worktrees";

export type SessionTabStripProps = {
  resolved: ResolvedSelection;
  onSelectSession: (key: SessionKey) => void;
  onNewSession?: (() => void) | undefined;
  showNavigatorToggle: boolean;
  navigatorExpanded: boolean;
  onToggleNavigator: () => void;
  showInspectorToggle: boolean;
  inspectorExpanded: boolean;
  onToggleInspector: () => void;
  className?: string;
};

const ACTIVITY_DOT_CLASS: Readonly<Record<SessionActivity, string>> = {
  running: "bg-positive",
  waiting: "bg-warning",
  idle: "bg-fg-muted",
  "needs-review": "bg-info",
  error: "bg-error",
};

const STRIP_ACTIONS = [
  { id: "new", label: "New session", icon: Plus },
  { id: "more", label: "More session actions", icon: MoreHorizontal },
] as const;

function resolveDotClass(resolved: ResolvedSelection, activity: SessionActivity): string {
  if (resolved.kind === "host-unavailable") {
    return resolved.host.connection.kind === "reconnecting" ? "bg-warning" : "bg-error";
  }
  return ACTIVITY_DOT_CLASS[activity];
}

function nextTabIndex(key: string, current: number, count: number): number {
  if (key === "ArrowRight") return (current + 1) % count;
  if (key === "ArrowLeft") return (current - 1 + count) % count;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  return -1;
}

export function SessionTabStrip({
  resolved,
  onSelectSession,
  onNewSession,
  showNavigatorToggle,
  navigatorExpanded,
  onToggleNavigator,
  showInspectorToggle,
  inspectorExpanded,
  onToggleInspector,
  className,
}: SessionTabStripProps) {
  const tabRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const mod = modKeyLabel();
  const hasWorktree = resolved.kind === "ready" || resolved.kind === "host-unavailable";
  const sessions = hasWorktree
    ? resolved.worktree.sessions.length > 0
      ? resolved.worktree.sessions
      : [resolved.session]
    : [];

  const handleKey = (e: KeyboardEvent<HTMLButtonElement>, worktreeId: string, i: number) => {
    const target = sessions[nextTabIndex(e.key, i, sessions.length)];
    if (!target) return;
    e.preventDefault();
    onSelectSession({ worktreeId, sessionId: target.id });
    tabRefs.current.get(target.id)?.focus();
  };

  return (
    <header
      data-slot="session-tab-strip"
      className={cn(
        "flex h-9 w-full min-w-0 shrink-0 items-center gap-1 overflow-hidden border-b border-line-subtle bg-chat-canvas px-2",
        className,
      )}
    >
      {showNavigatorToggle ? (
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Toggle navigator"
          aria-expanded={navigatorExpanded}
          title={`Toggle navigator (${mod}+B)`}
          onClick={onToggleNavigator}
        >
          <PanelLeft />
        </Button>
      ) : null}

      {hasWorktree ? (
        <div
          role="tablist"
          aria-label="Worktree sessions"
          className="flex min-w-0 flex-1 items-center gap-0.5 overflow-hidden"
        >
          {sessions.map((session, index) => {
            const isActive = session.id === resolved.session.id;
            const prevIsActive = index > 0 && sessions[index - 1]?.id === resolved.session.id;
            const identity = `${resolved.worktree.name} / ${session.id}`;
            const dotClass = resolveDotClass(resolved, session.activity);
            return (
              <Fragment key={session.id}>
                {index > 0 && !isActive && !prevIsActive ? (
                  <span aria-hidden="true" className="h-3.5 w-px shrink-0 bg-line-subtle" />
                ) : null}
                <button
                  ref={(node) => {
                    if (node) tabRefs.current.set(session.id, node);
                    else tabRefs.current.delete(session.id);
                  }}
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  tabIndex={isActive ? 0 : -1}
                  data-slot="session-tab"
                  data-active={isActive ? "true" : undefined}
                  title={`${identity} — ${session.title}`}
                  onClick={() =>
                    onSelectSession({ worktreeId: resolved.worktree.id, sessionId: session.id })
                  }
                  onKeyDown={(event) => handleKey(event, resolved.worktree.id, index)}
                  className={cn(
                    "flex h-7 min-w-0 cursor-pointer items-center gap-1.5 rounded-md text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-inset",
                    isActive
                      ? "max-w-56 shrink bg-tab-active px-2.5 font-medium text-fg"
                      : "max-w-44 flex-1 px-2 text-fg-muted hover:bg-elevated hover:text-fg",
                  )}
                >
                  <span
                    aria-hidden="true"
                    className={cn("size-1.5 shrink-0 rounded-full", dotClass)}
                  />
                  <span className="min-w-0 truncate">{session.title}</span>
                  {isActive ? (
                    <span data-slot="header-session-id" className="sr-only">
                      {identity}
                    </span>
                  ) : null}
                </button>
              </Fragment>
            );
          })}
        </div>
      ) : (
        <div className="flex min-w-0 flex-1 items-center overflow-hidden px-1">
          <span className="min-w-0 truncate text-xs text-fg-muted">
            {resolved.kind === "loading" ? "Loading workspace…" : "No workspace selected"}
          </span>
        </div>
      )}

      <div className="flex shrink-0 items-center gap-0.5">
        {STRIP_ACTIONS.map(({ id, label, icon: Icon }) =>
          id === "new" && onNewSession && hasWorktree ? (
            <Button
              key={id}
              variant="ghost"
              size="icon-sm"
              data-slot="new-session-button"
              aria-label={label}
              title={label}
              onClick={onNewSession}
            >
              <Icon className="size-3.5 shrink-0" aria-hidden="true" />
            </Button>
          ) : (
            <button
              key={id}
              type="button"
              disabled
              aria-label={label}
              title={`${label} (unavailable in preview)`}
              className="flex size-7 cursor-not-allowed items-center justify-center rounded-md text-fg-muted opacity-70"
            >
              <Icon className="size-3.5 shrink-0" aria-hidden="true" />
            </button>
          ),
        )}
        {showInspectorToggle ? (
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Toggle inspector"
            aria-expanded={inspectorExpanded}
            title={`Toggle inspector (${mod}+I)`}
            onClick={onToggleInspector}
          >
            <PanelRight />
          </Button>
        ) : null}
      </div>
    </header>
  );
}
