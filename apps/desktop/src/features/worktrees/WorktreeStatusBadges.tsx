import {
  Activity,
  Check,
  CircleAlert,
  Clock,
  Eye,
  type LucideIcon,
  PauseCircle,
  RefreshCw,
  TriangleAlert,
} from "lucide-react";
import { cn } from "../../design-system/cn";
import { TruncatedLabel } from "../../design-system/primitives";
import {
  activityTextLabel,
  type ExecutionHost,
  formatHostStatusLabel,
  type HostConnectionState,
  type SessionActivity,
} from "./model";

const ACTIVITY_META: Readonly<
  Record<SessionActivity, { Icon: LucideIcon; className: string; activeClassName: string }>
> = {
  running: { Icon: Activity, className: "text-positive", activeClassName: "text-positive" },
  waiting: { Icon: Clock, className: "text-warning", activeClassName: "text-warning" },
  "needs-review": { Icon: Eye, className: "text-info", activeClassName: "text-info" },
  error: { Icon: CircleAlert, className: "text-error", activeClassName: "text-error" },
  idle: { Icon: Check, className: "text-fg-muted", activeClassName: "text-fg" },
};

export function SessionStatusCue({
  activity,
  hostConnection,
  isActive,
}: {
  activity: SessionActivity;
  hostConnection: HostConnectionState | undefined;
  isActive: boolean;
}) {
  if (hostConnection?.kind === "unavailable") {
    return (
      <span
        className={cn(
          "inline-flex shrink-0 items-center gap-1 text-xs font-medium",
          isActive ? "text-fg" : "text-error",
        )}
      >
        <PauseCircle className="size-3.5 shrink-0" aria-hidden="true" />
        <span>Paused</span>
      </span>
    );
  }
  if (hostConnection?.kind === "reconnecting") {
    return (
      <span
        className={cn(
          "inline-flex shrink-0 items-center gap-1 text-xs font-medium",
          isActive ? "text-fg" : "text-warning",
        )}
      >
        <RefreshCw className="size-3 shrink-0" aria-hidden="true" />
        <span>Reconnecting…</span>
      </span>
    );
  }
  const { Icon, className, activeClassName } = ACTIVITY_META[activity];
  return (
    <span className="inline-flex shrink-0 items-center">
      <Icon
        className={cn("size-3.5 shrink-0", isActive ? activeClassName : className)}
        aria-hidden="true"
      />
      <span className="sr-only">{activityTextLabel(activity)}</span>
    </span>
  );
}

export function HostIssueBadge({ host }: { host: ExecutionHost | undefined }) {
  if (!host) {
    return (
      <span className="inline-flex max-w-full shrink-0 items-center rounded-xs border border-line-subtle bg-elevated px-1.5 py-0.5 text-xs text-fg-muted">
        <TruncatedLabel text="Unknown host" />
      </span>
    );
  }
  if (host.connection.kind === "connected") return null;
  const isReconnecting = host.connection.kind === "reconnecting";
  return (
    <span
      className={cn(
        "inline-flex max-w-full shrink-0 items-center gap-1 rounded-xs border border-line-subtle bg-elevated px-1.5 py-0.5 text-xs font-medium",
        isReconnecting ? "text-warning" : "text-error",
      )}
    >
      {isReconnecting ? (
        <RefreshCw className="size-3 shrink-0" aria-hidden="true" />
      ) : (
        <TriangleAlert className="size-3 shrink-0" aria-hidden="true" />
      )}
      <span className="inline-flex min-w-0 items-center">
        <TruncatedLabel text={host.shortLabel} />
        <span className="shrink-0">
          {"\u00a0·\u00a0"}
          {formatHostStatusLabel(host.connection)}
        </span>
      </span>
    </span>
  );
}
