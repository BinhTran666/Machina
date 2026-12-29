import { ChevronRight, FileText, Pencil, Search, Terminal } from "lucide-react";
import {
  Content as CollapsibleContent,
  Root as CollapsibleRoot,
  Trigger as CollapsibleTrigger,
} from "radix-ui/collapsible";
import { type ReactNode, Fragment, useEffect, useRef, useState } from "react";
import { cn } from "../../design-system/cn";
import { LoadingSpinner, TruncatedLabel } from "../../design-system/primitives";
import type {
  ChatDensity,
  ToolCallKind,
  ToolCallRecord,
  ToolExecutionStatus,
} from "./conversation-types";

export type ToolExecutionCardProps = {
  readonly toolCall: ToolCallRecord;
  readonly density?: ChatDensity | undefined;
  readonly defaultExpanded?: boolean | undefined;
};

type StatusBadgeMeta = {
  readonly label: string;
  readonly className: string;
};

const TRIGGER_PADDING_BY_DENSITY: Readonly<Record<ChatDensity, string>> = {
  compact: "px-2.5 py-1.5",
  comfortable: "px-3 py-2",
};

const STATUS_BADGE: Readonly<Record<ToolExecutionStatus, StatusBadgeMeta>> = {
  pending: { label: "Pending", className: "text-fg-muted" },
  awaiting_permission: { label: "Needs approval", className: "text-warning" },
  running: { label: "Running", className: "text-fg-muted" },
  completed: { label: "Completed", className: "text-positive" },
  denied: { label: "Denied", className: "text-error" },
  dismissed: { label: "Dismissed", className: "text-fg-muted" },
  cancelled: { label: "Cancelled", className: "text-fg-muted" },
  failed: { label: "Failed", className: "text-error" },
};

function renderToolKindIcon(kind: ToolCallKind): ReactNode {
  switch (kind) {
    case "read":
      return <FileText aria-hidden className="size-3.5 shrink-0 text-fg-muted" />;
    case "edit":
      return <Pencil aria-hidden className="size-3.5 shrink-0 text-fg-muted" />;
    case "command":
      return <Terminal aria-hidden className="size-3.5 shrink-0 text-fg-muted" />;
    case "search":
      return <Search aria-hidden className="size-3.5 shrink-0 text-fg-muted" />;
  }
}

function ToolOutputBox({ output }: { readonly output: string }) {
  const preRef = useRef<HTMLPreElement>(null);
  const [overflowsX, setOverflowsX] = useState(false);

  useEffect(() => {
    const el = preRef.current;
    if (!el) return;
    const measure = () => setOverflowsX(el.scrollWidth > el.clientWidth + 1);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [output]);

  return (
    <div className="flex flex-col gap-1">
      {overflowsX ? <span className="self-end text-xs text-fg-muted">Scroll ↔</span> : null}
      <div className="relative overflow-hidden rounded-sm border border-line-subtle bg-canvas">
        <pre
          ref={preRef}
          tabIndex={0}
          aria-label="Simulated tool output"
          className="m-0 max-h-56 overflow-auto whitespace-pre p-2.5 pr-5 font-mono text-xs leading-relaxed text-fg outline-none focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-inset [scrollbar-width:thin]"
        >
          {output || "No simulated output yet."}
        </pre>
        {overflowsX ? (
          <div
            aria-hidden
            className="pointer-events-none absolute inset-y-0 right-0 w-7 bg-gradient-to-l from-canvas to-transparent"
          />
        ) : null}
      </div>
    </div>
  );
}

function renderBreakablePath(text: string): ReactNode {
  const segments = text.split("/");
  if (segments.length <= 1) return text;
  const counts = new Map<string, number>();
  return segments.map((segment, index) => {
    const seen = (counts.get(segment) ?? 0) + 1;
    counts.set(segment, seen);
    const key = JSON.stringify([segment, seen]);
    return (
      <Fragment key={key}>
        {index > 0 ? (
          <>
            /<wbr />
          </>
        ) : null}
        {segment}
      </Fragment>
    );
  });
}

/** Collapsible card showing a simulated tool invocation and plain-text output. */
export function ToolExecutionCard({
  toolCall,
  density = "comfortable",
  defaultExpanded = false,
}: ToolExecutionCardProps) {
  const statusBadge = STATUS_BADGE[toolCall.status];
  const hasDuration = toolCall.durationLabel !== undefined && toolCall.durationLabel.length > 0;

  return (
    <CollapsibleRoot
      defaultOpen={defaultExpanded}
      data-chat-tool-card={toolCall.id}
      data-tool-status={toolCall.status}
      className="@container rounded-md border border-line-subtle bg-surface"
    >
      <CollapsibleTrigger
        className={cn(
          "group flex w-full min-w-0 flex-wrap items-center gap-x-2 gap-y-1 rounded-md text-left outline-none transition-colors hover:bg-elevated focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-inset @lg:flex-nowrap",
          TRIGGER_PADDING_BY_DENSITY[density],
        )}
      >
        <ChevronRight
          aria-hidden
          className="size-3.5 shrink-0 text-fg-muted transition-transform duration-[var(--duration-fast)] ease-out group-data-[state=open]:rotate-90"
        />
        {renderToolKindIcon(toolCall.kind)}
        <span className="shrink-0 font-mono text-xs font-medium text-fg">{toolCall.name}</span>
        <span className="order-3 min-w-0 basis-full pl-5 font-mono text-xs text-fg-muted @lg:order-none @lg:basis-0 @lg:flex-1 @lg:pl-0">
          <span className="block break-words @lg:hidden">
            {renderBreakablePath(toolCall.target)}
          </span>
          <span className="hidden min-w-0 @lg:block">
            <TruncatedLabel text={toolCall.target} />
          </span>
        </span>
        <span
          className={cn(
            "ml-auto inline-flex shrink-0 items-center gap-1.5 text-xs font-medium @lg:ml-0",
            statusBadge.className,
          )}
        >
          {toolCall.status === "running" ? <LoadingSpinner label="Running simulated tool" /> : null}
          <span>{statusBadge.label}</span>
        </span>
        {hasDuration ? (
          <span className="hidden shrink-0 font-mono text-xs text-fg-muted tabular-nums @lg:inline">
            {toolCall.durationLabel}
          </span>
        ) : null}
      </CollapsibleTrigger>
      <CollapsibleContent className="flex flex-col gap-2 border-t border-line-subtle px-3 py-2.5">
        <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
          <p className="m-0 min-w-0 break-words text-xs text-fg-muted">{toolCall.summary}</p>
          <span className="shrink-0 font-mono text-xs text-fg-muted">
            Simulated output — not executed
          </span>
        </div>
        <ToolOutputBox output={toolCall.output} />
      </CollapsibleContent>
    </CollapsibleRoot>
  );
}
