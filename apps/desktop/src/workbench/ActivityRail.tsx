import {
  BarChart2,
  Bell,
  BookOpen,
  CalendarClock,
  Crosshair,
  Files,
  Layers,
  List,
  MoreHorizontal,
} from "lucide-react";
import type { ComponentType } from "react";
import { cn } from "../design-system/cn";

export type ActivityRailProps = {
  topUtilitySpacer?: boolean;
  className?: string;
};

type RailPreviewItem = {
  readonly id: string;
  readonly label: string;
  readonly icon: ComponentType<{ className?: string; "aria-hidden"?: boolean | "true" }>;
  readonly unreadDot?: boolean;
};

const TOP_PREVIEW_ITEMS: readonly RailPreviewItem[] = [
  { id: "notifications", label: "Notifications", icon: Bell, unreadDot: true },
  { id: "tasks", label: "Tasks", icon: List },
  { id: "schedules", label: "Schedules", icon: CalendarClock },
  { id: "files", label: "Files", icon: Files },
  { id: "docs", label: "Documentation", icon: BookOpen },
  { id: "more", label: "More views", icon: MoreHorizontal },
];

const BOTTOM_PREVIEW_ITEMS: readonly RailPreviewItem[] = [
  { id: "focus", label: "Focus target", icon: Crosshair },
  { id: "metrics", label: "Workspace usage", icon: BarChart2 },
];

function DisabledRailButton({ item }: { readonly item: RailPreviewItem }) {
  const Icon = item.icon;
  return (
    <button
      type="button"
      disabled
      aria-label={item.label}
      title={`${item.label} (preview only)`}
      className="relative flex size-8 cursor-not-allowed items-center justify-center rounded-md text-fg-muted opacity-70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-inset"
    >
      <Icon className="size-4 shrink-0" aria-hidden="true" />
      {item.unreadDot ? (
        <span
          aria-hidden="true"
          className="absolute top-1.5 right-1.5 size-1.5 rounded-full bg-info"
        />
      ) : null}
    </button>
  );
}

export function ActivityRail({ topUtilitySpacer = false, className }: ActivityRailProps) {
  return (
    <nav
      aria-label="Workspace activity"
      data-slot="activity-rail"
      className={cn(
        "flex w-10 shrink-0 flex-col items-center justify-between border-r border-line-subtle bg-sidebar-rail pb-2 select-none",
        topUtilitySpacer ? "pt-0" : "pt-2",
        className,
      )}
    >
      <div className="flex flex-col items-center gap-1">
        {topUtilitySpacer ? (
          <div className="flex h-9 w-full items-center justify-center">
            <button
              type="button"
              disabled
              aria-label="Application menu"
              title="Application menu (preview only)"
              className="flex size-7 cursor-not-allowed items-center justify-center rounded-md text-fg-muted opacity-70"
            >
              <MoreHorizontal className="size-4 shrink-0" aria-hidden="true" />
            </button>
          </div>
        ) : null}
        <button
          type="button"
          aria-label="Workspaces"
          aria-current="page"
          title="Workspaces (current view)"
          className="flex size-8 cursor-default items-center justify-center rounded-md bg-elevated text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-inset"
        >
          <Layers className="size-4 shrink-0" aria-hidden="true" />
        </button>
        {TOP_PREVIEW_ITEMS.map((item) => (
          <DisabledRailButton key={item.id} item={item} />
        ))}
      </div>

      <div className="flex flex-col items-center gap-1">
        {BOTTOM_PREVIEW_ITEMS.map((item) => (
          <DisabledRailButton key={item.id} item={item} />
        ))}
        <span
          aria-label="Machina workspace"
          title="Machina"
          className="mt-0.5 flex size-7 items-center justify-center rounded-full border border-line-divider bg-elevated text-xs font-semibold text-fg"
        >
          M
        </span>
      </div>
    </nav>
  );
}
