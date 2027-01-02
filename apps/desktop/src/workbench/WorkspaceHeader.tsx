import { GitBranch, Monitor, PanelLeft, PanelRight, Terminal } from "lucide-react";
import { cn } from "../design-system/cn";
import { modKeyLabel } from "../design-system/platform-keys";
import { Button, TruncatedLabel } from "../design-system/primitives";
import type { ResolvedSelection, SessionActivity } from "../features/worktrees";
import type { ViewportTier } from "./layout-model";

export type WorkspaceHeaderProps = {
  resolved: ResolvedSelection;
  viewportTier: ViewportTier;
  navigatorExpanded: boolean;
  inspectorExpanded: boolean;
  onToggleNavigator: () => void;
  onToggleInspector: () => void;
  demoLabel?: string | null;
  className?: string;
};

type StatusBadgeTone = {
  readonly label: string;
  readonly dotClass: string;
  readonly textClass: string;
};

const ACTIVITY_BADGE: Record<SessionActivity, StatusBadgeTone> = {
  running: {
    label: "Running",
    dotClass: "bg-positive",
    textClass: "text-positive",
  },
  waiting: {
    label: "Waiting",
    dotClass: "bg-warning",
    textClass: "text-warning",
  },
  idle: {
    label: "Idle",
    dotClass: "bg-fg-muted",
    textClass: "text-fg-muted",
  },
  "needs-review": {
    label: "Needs review",
    dotClass: "bg-info",
    textClass: "text-info",
  },
  error: {
    label: "Error",
    dotClass: "bg-error",
    textClass: "text-error",
  },
};

function StatusBadge({ tone, slot }: { readonly tone: StatusBadgeTone; readonly slot: string }) {
  return (
    <span
      data-slot={slot}
      className={cn(
        "inline-flex shrink-0 items-center gap-1.5 rounded-md border border-line-subtle bg-surface px-2 py-0.5 text-xs font-medium whitespace-nowrap",
        tone.textClass,
      )}
    >
      <span aria-hidden="true" className={cn("size-1.5 shrink-0 rounded-full", tone.dotClass)} />
      {tone.label}
    </span>
  );
}

function DemoBadge({ label }: { readonly label: string }) {
  return (
    <span
      data-slot="header-demo-badge"
      className="hidden shrink-0 items-center rounded-xs border border-line-subtle bg-surface px-1.5 py-0.5 text-xs font-medium text-fg-muted whitespace-nowrap @xs:inline-flex"
    >
      {label}
    </span>
  );
}

function HostPill({
  kind,
  label,
}: {
  readonly kind: "windows" | "wsl" | "macos" | "linux";
  readonly label: string;
}) {
  return (
    <span
      data-slot="header-host-pill"
      className="hidden shrink-0 items-center gap-1 rounded-md border border-line-subtle bg-surface px-2 py-0.5 text-xs text-fg-muted whitespace-nowrap @sm:inline-flex"
    >
      {kind === "wsl" ? (
        <Terminal className="size-3 shrink-0" aria-hidden="true" />
      ) : (
        <Monitor className="size-3 shrink-0" aria-hidden="true" />
      )}
      <span>{label}</span>
    </span>
  );
}

function renderHeaderContent(
  resolved: ResolvedSelection,
  _viewportTier: ViewportTier,
  demoLabel?: string | null,
) {
  if (resolved.kind === "loading") {
    return (
      <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
        <span className="min-w-0 truncate text-xs text-fg-muted">Loading workspace…</span>
        {demoLabel ? (
          <div className="ml-auto flex shrink-0 items-center">
            <DemoBadge label={demoLabel} />
          </div>
        ) : null}
      </div>
    );
  }

  if (resolved.kind === "none") {
    return (
      <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
        <span className="min-w-0 truncate text-xs text-fg-muted">No workspace selected</span>
        {demoLabel ? (
          <div className="ml-auto flex shrink-0 items-center">
            <DemoBadge label={demoLabel} />
          </div>
        ) : null}
      </div>
    );
  }

  const identity = `${resolved.worktree.name} / ${resolved.session.id}`;

  if (resolved.kind === "host-unavailable") {
    const tone: StatusBadgeTone =
      resolved.host.connection.kind === "reconnecting"
        ? {
            label: "Reconnecting…",
            dotClass: "bg-warning",
            textClass: "text-warning",
          }
        : {
            label: "Unavailable",
            dotClass: "bg-error",
            textClass: "text-error",
          };

    return (
      <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
        <span className="inline-flex h-7 min-w-0 max-w-full items-center gap-1.5 overflow-hidden rounded-md bg-tab-active px-2.5 text-xs text-fg @lg:shrink-0">
          <span
            aria-hidden="true"
            className={cn("size-1.5 shrink-0 rounded-full", tone.dotClass)}
          />
          <span
            data-slot="header-session-id"
            className="min-w-0 truncate font-mono font-medium whitespace-nowrap text-fg"
          >
            {identity}
          </span>
        </span>
        <HostPill kind={resolved.host.kind} label={resolved.host.shortLabel} />
        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          <StatusBadge tone={tone} slot="header-host-status" />
          {demoLabel ? <DemoBadge label={demoLabel} /> : null}
        </div>
      </div>
    );
  }

  const activityTone = ACTIVITY_BADGE[resolved.session.activity];

  return (
    <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
      <span className="inline-flex h-7 min-w-0 max-w-full items-center gap-1.5 overflow-hidden rounded-md bg-tab-active px-2.5 text-xs text-fg @lg:shrink-0">
        <span
          aria-hidden="true"
          className={cn("size-1.5 shrink-0 rounded-full", activityTone.dotClass)}
        />
        <span
          data-slot="header-session-id"
          className="min-w-0 truncate font-mono font-medium whitespace-nowrap text-fg"
        >
          {identity}
        </span>
        <TruncatedLabel
          text={resolved.session.title}
          className="hidden min-w-0 text-xs text-fg-muted @3xl:block"
        />
      </span>
      <span
        data-slot="header-branch-pill"
        className="hidden min-w-0 max-w-60 shrink items-center gap-1 overflow-hidden rounded-md border border-line-subtle bg-surface px-2 py-0.5 font-mono text-xs text-fg-muted @xl:inline-flex"
      >
        <GitBranch className="size-3 shrink-0" aria-hidden="true" />
        <TruncatedLabel text={resolved.worktree.branch} />
      </span>
      <HostPill kind={resolved.host.kind} label={resolved.host.shortLabel} />
      <div className="ml-auto flex shrink-0 items-center gap-1.5">
        <StatusBadge tone={activityTone} slot="header-activity-badge" />
        {demoLabel ? <DemoBadge label={demoLabel} /> : null}
      </div>
    </div>
  );
}

export function WorkspaceHeader({
  resolved,
  viewportTier,
  navigatorExpanded,
  inspectorExpanded,
  onToggleNavigator,
  onToggleInspector,
  demoLabel,
  className,
}: WorkspaceHeaderProps) {
  const mod = modKeyLabel();

  return (
    <header
      data-slot="workspace-header"
      className={cn(
        "@container flex h-10 w-full min-w-0 shrink-0 items-center gap-1.5 overflow-hidden border-b border-line-subtle bg-canvas px-2",
        className,
      )}
    >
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

      {renderHeaderContent(resolved, viewportTier, demoLabel)}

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
    </header>
  );
}
