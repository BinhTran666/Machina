import { ChevronRight, FileDiff } from "lucide-react";
import {
  Content as CollapsibleContent,
  Root as CollapsibleRoot,
  Trigger as CollapsibleTrigger,
} from "radix-ui/collapsible";
import { Fragment, type ReactNode, useEffect, useRef, useState } from "react";
import { cn } from "../../../design-system/cn";
import { Button, TruncatedLabel } from "../../../design-system/primitives";
import type { ChatDensity } from "../conversation-types";
import type { DiffFileSummary, DiffLineKind, ParsedDiff } from "./diff-patch";
import "./transcript-surfaces.css";

const DIFF_LINE_PREVIEW_LIMIT = 40;

const DIFF_LINE_CLASSES: Readonly<Record<DiffLineKind, string>> = {
  meta: "text-fg-muted",
  hunk: "bg-elevated text-info",
  add: "bg-diff-add-bg text-diff-add-fg",
  del: "bg-diff-del-bg text-diff-del-fg",
  context: "text-fg",
};

const TRIGGER_PADDING: Readonly<Record<ChatDensity, string>> = {
  compact: "px-2.5 py-1.5",
  comfortable: "px-3 py-2",
};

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

export function DiffFileTotalsBar({ summary }: { readonly summary: DiffFileSummary }) {
  const fileLabel =
    summary.fileCount === 1 ? "1 file changed" : `${summary.fileCount} files changed`;
  return (
    <div
      data-transcript-diff-totals
      className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 rounded-md border border-line-subtle bg-surface px-3 py-1.5 text-xs"
    >
      <span className="inline-flex items-center gap-1.5 font-medium text-fg">
        <FileDiff aria-hidden className="size-3.5 shrink-0 text-fg-muted" />
        <span className="tabular-nums">{fileLabel}</span>
      </span>
      <span className="font-mono font-medium text-diff-add-fg tabular-nums">
        +{summary.additions}
      </span>
      <span className="font-mono font-medium text-diff-del-fg tabular-nums">
        -{summary.deletions}
      </span>
    </div>
  );
}

export type DiffBlockCardProps = {
  readonly diff: ParsedDiff;
  readonly density?: ChatDensity | undefined;
  readonly defaultExpanded?: boolean | undefined;
};

/** Collapsible inline unified diff viewer using semantic diff tokens and inset focus rings. */
export function DiffBlockCard({
  diff,
  density = "comfortable",
  defaultExpanded = true,
}: DiffBlockCardProps) {
  const [showAll, setShowAll] = useState(false);
  const [overflowsX, setOverflowsX] = useState(false);
  const viewportRef = useRef<HTMLDivElement>(null);

  const hasLongDiff = diff.lines.length > DIFF_LINE_PREVIEW_LIMIT;
  const visibleLines =
    hasLongDiff && !showAll ? diff.lines.slice(0, DIFF_LINE_PREVIEW_LIMIT) : diff.lines;

  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const measure = () => setOverflowsX(el.scrollWidth > el.clientWidth + 1);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [visibleLines.length, diff.path]);

  return (
    <CollapsibleRoot
      defaultOpen={defaultExpanded}
      data-transcript-diff-card={diff.path}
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
        <FileDiff aria-hidden className="size-3.5 shrink-0 text-fg-muted" />
        <span className="order-3 min-w-0 basis-full pl-5 font-mono text-xs text-fg @lg:order-none @lg:basis-0 @lg:flex-1 @lg:pl-0">
          <span className="block break-words @lg:hidden">{renderBreakablePath(diff.path)}</span>
          <span className="hidden min-w-0 @lg:block">
            <TruncatedLabel text={diff.path} />
          </span>
        </span>
        <span className="ml-auto flex shrink-0 items-center gap-2 font-mono text-xs tabular-nums @lg:ml-0">
          <span className="text-diff-add-fg">+{diff.additions}</span>
          <span className="text-diff-del-fg">-{diff.deletions}</span>
        </span>
      </CollapsibleTrigger>
      <CollapsibleContent className="flex flex-col gap-1.5 border-t border-line-subtle p-2.5">
        {overflowsX ? <span className="self-end text-xs text-fg-muted">Scroll ↔</span> : null}
        <div className="relative overflow-hidden rounded-sm border border-line-subtle bg-canvas">
          <div
            ref={viewportRef}
            tabIndex={0}
            role="region"
            aria-label={`Diff for ${diff.path}`}
            data-transcript-diff-viewport
            className="max-h-72 overflow-auto font-mono text-xs leading-relaxed outline-none focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-inset [scrollbar-width:thin]"
          >
            {visibleLines.length === 0 ? (
              <p className="m-0 px-3 py-2 text-fg-muted">Empty patch.</p>
            ) : (
              <div className="min-w-max">
                {visibleLines.map((line) => (
                  <div
                    key={line.id}
                    data-diff-line-kind={line.kind}
                    className={cn("flex items-stretch px-2", DIFF_LINE_CLASSES[line.kind])}
                  >
                    <span
                      aria-hidden
                      className="w-8 shrink-0 select-none pr-1.5 text-right text-fg-muted tabular-nums"
                    >
                      {line.oldLine ?? ""}
                    </span>
                    <span
                      aria-hidden
                      className="w-8 shrink-0 select-none pr-2 text-right text-fg-muted tabular-nums"
                    >
                      {line.newLine ?? ""}
                    </span>
                    <span className="whitespace-pre pr-4">{line.text}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
          {overflowsX ? (
            <div
              aria-hidden
              className="transcript-code-fade pointer-events-none absolute inset-y-0 right-0 w-7"
            />
          ) : null}
        </div>
        {hasLongDiff ? (
          <div className="flex items-center justify-end">
            <Button
              variant="ghost"
              size="xs"
              data-transcript-diff-toggle
              onClick={() => setShowAll((prev) => !prev)}
            >
              {showAll ? "Show fewer lines" : `Show all ${diff.lines.length} lines`}
            </Button>
          </div>
        ) : null}
      </CollapsibleContent>
    </CollapsibleRoot>
  );
}
