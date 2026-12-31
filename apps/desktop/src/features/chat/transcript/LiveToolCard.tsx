import { ChevronRight, Wrench } from "lucide-react";
import {
  Content as CollapsibleContent,
  Root as CollapsibleRoot,
  Trigger as CollapsibleTrigger,
} from "radix-ui/collapsible";
import { useEffect, useRef, useState } from "react";
import type { ToolStatus } from "../../../bindings/bindings";
import { cn } from "../../../design-system/cn";
import { Button, LoadingSpinner, TruncatedLabel } from "../../../design-system/primitives";
import type { ChatDensity } from "../conversation-types";
import { DiffBlockCard } from "./DiffBlockCard";
import type { ProjectedToolCall } from "./transcript-projection";
import "./transcript-surfaces.css";

const OUTPUT_COLLAPSED_LINE_LIMIT = 18;

const TRIGGER_PADDING: Readonly<Record<ChatDensity, string>> = {
  compact: "px-2.5 py-1.5",
  comfortable: "px-3 py-2",
};

const STATUS_META: Readonly<
  Record<ToolStatus, { readonly label: string; readonly className: string }>
> = {
  pending: { label: "Pending", className: "text-fg-muted" },
  running: { label: "Running", className: "text-info" },
  completed: { label: "Completed", className: "text-positive" },
  denied: { label: "Denied", className: "text-error" },
  failed: { label: "Failed", className: "text-error" },
  cancelled: { label: "Cancelled", className: "text-fg-muted" },
};

function ToolOutputPanel({ title, output }: { readonly title: string; readonly output: string }) {
  const preRef = useRef<HTMLPreElement>(null);
  const [overflowsX, setOverflowsX] = useState(false);
  const [expandedHeight, setExpandedHeight] = useState(false);

  const lineCount = output.length === 0 ? 0 : output.split("\n").length;
  const canExpandHeight = lineCount > OUTPUT_COLLAPSED_LINE_LIMIT;

  useEffect(() => {
    const el = preRef.current;
    if (!el) return;
    const measure = () => setOverflowsX(el.scrollWidth > el.clientWidth + 1);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [output, expandedHeight]);

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-fg-muted">
        <span className="tabular-nums">
          {lineCount === 0 ? "No output yet" : `${lineCount} line${lineCount === 1 ? "" : "s"}`}
        </span>
        <div className="flex items-center gap-2">
          {overflowsX ? <span>Scroll ↔</span> : null}
          {canExpandHeight ? (
            <Button
              variant="ghost"
              size="xs"
              data-transcript-output-expand
              onClick={() => setExpandedHeight((prev) => !prev)}
            >
              {expandedHeight ? "Collapse output" : "Expand output"}
            </Button>
          ) : null}
        </div>
      </div>
      <div className="relative overflow-hidden rounded-sm border border-line-subtle bg-canvas">
        <pre
          ref={preRef}
          tabIndex={0}
          data-transcript-tool-output
          aria-label={`${title} output`}
          className={cn(
            "m-0 overflow-auto whitespace-pre p-2.5 pr-5 font-mono text-xs leading-relaxed text-fg outline-none focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-inset [scrollbar-width:thin]",
            expandedHeight ? "max-h-none" : "max-h-56",
          )}
        >
          {output.length > 0 ? output : "No output recorded."}
        </pre>
        {overflowsX ? (
          <div
            aria-hidden
            className="transcript-code-fade pointer-events-none absolute inset-y-0 right-0 w-7"
          />
        ) : null}
      </div>
    </div>
  );
}

export type LiveToolCardProps = {
  readonly tool: ProjectedToolCall;
  readonly density?: ChatDensity | undefined;
  readonly defaultExpanded?: boolean | undefined;
};

/** Controlled collapsible tool execution card keyed strictly by toolCallId. */
export function LiveToolCard({
  tool,
  density = "comfortable",
  defaultExpanded = false,
}: LiveToolCardProps) {
  const status = STATUS_META[tool.status];
  let totalAdd = 0;
  let totalDel = 0;
  for (const diff of tool.diffs) {
    totalAdd += diff.additions;
    totalDel += diff.deletions;
  }

  return (
    <CollapsibleRoot
      defaultOpen={defaultExpanded}
      data-transcript-tool-card={tool.toolCallId}
      data-transcript-tool-status={tool.status}
      className="@container min-w-0 max-w-full rounded-md border border-line-subtle bg-surface"
    >
      <CollapsibleTrigger
        className={cn(
          "group flex w-full min-w-0 flex-wrap items-center gap-x-2 gap-y-1 rounded-md text-left outline-none transition-colors hover:bg-elevated focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-inset @lg:flex-nowrap",
          TRIGGER_PADDING[density],
        )}
      >
        <ChevronRight
          aria-hidden
          className="size-3.5 shrink-0 text-fg-muted transition-transform duration-[var(--duration-fast)] ease-out group-data-[state=open]:rotate-90"
        />
        <Wrench aria-hidden className="size-3.5 shrink-0 text-fg-muted" />
        <span className="min-w-0 flex-1 text-xs font-medium text-fg">
          <TruncatedLabel text={tool.title} />
        </span>
        {tool.diffs.length > 0 ? (
          <span className="flex shrink-0 items-center gap-1.5 font-mono text-xs tabular-nums">
            <span className="text-diff-add-fg">+{totalAdd}</span>
            <span className="text-diff-del-fg">-{totalDel}</span>
          </span>
        ) : null}
        <span
          className={cn(
            "inline-flex shrink-0 items-center gap-1.5 text-xs font-medium",
            status.className,
          )}
        >
          {tool.status === "running" ? <LoadingSpinner label={`Running ${tool.title}`} /> : null}
          <span>{status.label}</span>
        </span>
      </CollapsibleTrigger>
      <CollapsibleContent className="flex flex-col gap-2.5 border-t border-line-subtle px-3 py-2.5">
        {tool.output.length > 0 || tool.diffs.length === 0 ? (
          <ToolOutputPanel title={tool.title} output={tool.output} />
        ) : null}
        {tool.diffs.length > 0 ? (
          <div className="flex min-w-0 flex-col gap-2">
            {tool.diffs.map((diff) => (
              <DiffBlockCard key={diff.path} diff={diff} density={density} defaultExpanded />
            ))}
          </div>
        ) : null}
      </CollapsibleContent>
    </CollapsibleRoot>
  );
}
