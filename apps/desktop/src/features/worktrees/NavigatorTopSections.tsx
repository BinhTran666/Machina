import {
  Bot,
  ChevronRight,
  Cpu,
  LayoutGrid,
  Plus,
  ShieldCheck,
  Sparkles,
  Terminal,
} from "lucide-react";
import { cn } from "../../design-system/cn";

export type NavigatorTopSectionsProps = {
  runningSessionCount: number;
  className?: string;
};

const PREVIEW_BOT_BADGES = [
  { id: "bot-general", label: "Automation bot", Icon: Bot },
  { id: "bot-compute", label: "Build runner bot", Icon: Cpu },
  { id: "bot-assist", label: "Review assistant bot", Icon: Sparkles },
  { id: "bot-shell", label: "Terminal check bot", Icon: Terminal },
  { id: "bot-guard", label: "Policy audit bot", Icon: ShieldCheck },
] as const;

export function NavigatorTopSections({
  runningSessionCount,
  className,
}: NavigatorTopSectionsProps) {
  return (
    <div data-slot="navigator-top-sections" className={cn("flex flex-col gap-1", className)}>
      <button
        type="button"
        disabled
        title="Preview only — dashboard not connected"
        className="flex h-8 w-full cursor-not-allowed items-center gap-2 rounded-sm px-1.5 text-left text-xs font-medium text-fg-muted opacity-80"
      >
        <LayoutGrid className="size-3.5 shrink-0 text-fg-muted" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate">Agent Dashboard</span>
        <span
          className="inline-flex shrink-0 items-center gap-1.5 text-xs text-fg-muted tabular-nums"
          aria-label={`${runningSessionCount} running sessions`}
        >
          <span className="size-1.5 rounded-full bg-positive" aria-hidden="true" />
          <span>{runningSessionCount}</span>
        </span>
      </button>

      <div className="flex items-center justify-between gap-2 px-1.5 py-1">
        <button
          type="button"
          disabled
          title="Preview only — bots not connected"
          className="inline-flex h-6 shrink-0 cursor-not-allowed items-center gap-1 rounded-sm text-left text-xs font-medium text-fg-muted opacity-80"
        >
          <span>Bots</span>
          <ChevronRight className="size-3.5 shrink-0 text-fg-muted" aria-hidden="true" />
        </button>
        <div
          className="flex shrink-0 items-center gap-1.5"
          role="group"
          aria-label="Preview bot badges"
        >
          {PREVIEW_BOT_BADGES.map(({ id, label, Icon }) => (
            <span
              key={id}
              title={`${label} (preview only)`}
              aria-hidden="true"
              className="flex size-6 shrink-0 items-center justify-center rounded-full border border-line-divider bg-elevated text-fg-muted opacity-80"
            >
              <Icon className="size-3" />
            </span>
          ))}
        </div>
      </div>

      <div className="my-1 border-t border-line-subtle" aria-hidden="true" />

      <div className="flex h-6 items-center justify-between gap-1 px-1.5">
        <span className="text-xs font-medium text-fg-muted">Projects</span>
        <button
          type="button"
          disabled
          aria-label="Add project (unavailable in preview)"
          title="Add project (unavailable in preview)"
          className="inline-flex size-5 shrink-0 cursor-not-allowed items-center justify-center rounded-sm text-fg-muted opacity-70"
        >
          <Plus className="size-3.5" aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
