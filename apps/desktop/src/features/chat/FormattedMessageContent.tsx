import { Check, Copy } from "lucide-react";
import { Fragment, useEffect, useRef, useState } from "react";
import { cn } from "../../design-system/cn";
import { Button } from "../../design-system/primitives";
import "./chat-surfaces.css";
import type { InlineSegment, MarkdownBlock } from "./markdown-blocks";
import { parseMarkdownBlocks } from "./markdown-blocks";

export type FormattedMessageContentProps = {
  readonly text: string;
  readonly keyPrefix: string;
  readonly className?: string | undefined;
};

const COPY_RESET_MS = 1500;

function renderInlineSegments(segments: readonly InlineSegment[]) {
  return segments.map((segment) => {
    if (segment.kind === "code") {
      return (
        <code
          key={segment.id}
          className="rounded-sm bg-elevated px-1.5 py-0.5 font-mono text-xs text-fg"
        >
          {segment.text}
        </code>
      );
    }
    if (segment.kind === "strong") {
      return (
        <strong key={segment.id} className="font-semibold text-fg">
          {segment.text}
        </strong>
      );
    }
    if (segment.kind === "link") {
      return (
        <a
          key={segment.id}
          href={segment.href}
          target="_blank"
          rel="noopener noreferrer"
          data-transcript-safe-link
          className="break-words text-info underline underline-offset-2 outline-none hover:opacity-90 focus-visible:rounded-xs focus-visible:ring-2 focus-visible:ring-focus-ring"
        >
          {segment.label}
        </a>
      );
    }
    if (segment.kind === "blocked_link") {
      return (
        <span
          key={segment.id}
          data-transcript-blocked-link={segment.rawScheme}
          className="inline-flex max-w-full flex-wrap items-baseline gap-1 rounded-xs border border-line-subtle bg-elevated px-1 py-0.5 text-xs text-fg-muted"
        >
          <span className="break-words text-fg">{segment.label}</span>
          <span className="font-mono text-warning">(blocked link)</span>
        </span>
      );
    }
    return <Fragment key={segment.id}>{segment.text}</Fragment>;
  });
}

type CodeBlockViewProps = {
  readonly language: string;
  readonly code: string;
  readonly closed: boolean;
};

function CodeBlockView({ language, code, closed }: CodeBlockViewProps) {
  const [copied, setCopied] = useState(false);
  const [overflowsX, setOverflowsX] = useState(false);
  const preRef = useRef<HTMLPreElement>(null);
  const resetTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    const el = preRef.current;
    if (!el) return;
    const measure = () => setOverflowsX(el.scrollWidth > el.clientWidth + 1);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [code]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (resetTimerRef.current !== null) {
        window.clearTimeout(resetTimerRef.current);
        resetTimerRef.current = null;
      }
    };
  }, []);

  function handleCopy() {
    const clipboard = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
    if (!clipboard || typeof clipboard.writeText !== "function") return;

    const markCopied = () => {
      if (!mountedRef.current) return;
      if (resetTimerRef.current !== null) {
        window.clearTimeout(resetTimerRef.current);
      }
      setCopied(true);
      resetTimerRef.current = window.setTimeout(() => {
        resetTimerRef.current = null;
        if (mountedRef.current) {
          setCopied(false);
        }
      }, COPY_RESET_MS);
    };

    try {
      void Promise.resolve(clipboard.writeText(code))
        .then(markCopied)
        .catch(() => {
          // Clipboard writes may be rejected in headless or restricted contexts.
        });
    } catch {
      // Clipboard API may throw synchronously when unavailable.
    }
  }

  const label = language.length > 0 ? language : "text";

  return (
    <div className="chat-canvas-surface min-w-0 max-w-full overflow-hidden rounded-lg border border-line-subtle">
      <div className="flex items-center justify-between gap-2 border-b border-line-subtle bg-surface px-3 py-1.5">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate font-mono text-xs text-fg-muted">{label}</span>
          {!closed ? (
            <span className="shrink-0 rounded-sm border border-line-subtle bg-elevated px-1.5 py-0.5 text-xs text-fg-muted">
              streaming
            </span>
          ) : null}
          {overflowsX ? <span className="shrink-0 text-xs text-fg-muted">Scroll ↔</span> : null}
        </div>
        <Button
          variant="ghost"
          size="xs"
          className="shrink-0"
          data-chat-code-copy
          onClick={handleCopy}
        >
          {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
          <span className="inline-grid text-left">
            <span
              aria-hidden={copied || undefined}
              className={cn("col-start-1 row-start-1", copied && "invisible")}
            >
              Copy
            </span>
            <span
              aria-hidden={!copied || undefined}
              className={cn("col-start-1 row-start-1", !copied && "invisible")}
            >
              Copied
            </span>
          </span>
        </Button>
        <span aria-live="polite" data-chat-code-copy-status className="sr-only">
          {copied ? "Copied" : ""}
        </span>
      </div>
      <div className="relative">
        <pre
          ref={preRef}
          tabIndex={0}
          aria-label={`${label} code block`}
          data-chat-code-block
          className="m-0 overflow-x-auto p-3 pr-5 font-mono text-xs leading-relaxed text-fg outline-none focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-inset [scrollbar-width:thin]"
        >
          <code>{code}</code>
        </pre>
        {overflowsX ? (
          <div
            aria-hidden
            className="chat-code-fade pointer-events-none absolute inset-y-0 right-0 w-8"
          />
        ) : null}
      </div>
    </div>
  );
}

function renderBlock(block: MarkdownBlock) {
  if (block.kind === "code") {
    return (
      <CodeBlockView
        key={block.id}
        language={block.language}
        code={block.code}
        closed={block.closed}
      />
    );
  }

  if (block.kind === "heading") {
    if (block.level === 1) {
      return (
        <h1
          key={block.id}
          className="m-0 mt-1 break-words text-base font-semibold leading-snug text-fg first:mt-0"
        >
          {renderInlineSegments(block.segments)}
        </h1>
      );
    }
    if (block.level === 2) {
      return (
        <h2
          key={block.id}
          className="m-0 mt-1 break-words text-sm font-semibold leading-snug text-fg first:mt-0"
        >
          {renderInlineSegments(block.segments)}
        </h2>
      );
    }
    return (
      <h3
        key={block.id}
        className="m-0 mt-0.5 break-words text-sm font-semibold leading-snug text-fg first:mt-0"
      >
        {renderInlineSegments(block.segments)}
      </h3>
    );
  }

  if (block.kind === "list") {
    if (block.ordered) {
      return (
        <ol
          key={block.id}
          className="chat-prose-body m-0 list-decimal space-y-1.5 pl-5 text-sm leading-6 marker:text-fg-muted"
        >
          {block.items.map((item) => (
            <li key={item.id} className="break-words pl-0.5">
              {renderInlineSegments(item.segments)}
            </li>
          ))}
        </ol>
      );
    }
    return (
      <ul
        key={block.id}
        className="chat-prose-body m-0 list-disc space-y-1.5 pl-5 text-sm leading-6 marker:text-fg-muted"
      >
        {block.items.map((item) => (
          <li key={item.id} className="break-words pl-0.5">
            {renderInlineSegments(item.segments)}
          </li>
        ))}
      </ul>
    );
  }

  return (
    <p
      key={block.id}
      className="chat-prose-body m-0 whitespace-pre-wrap break-words text-sm leading-6"
    >
      {renderInlineSegments(block.segments)}
    </p>
  );
}

/**
 * Renders a safe subset of Markdown using escaped React text nodes only.
 * Raw HTML markup is never parsed, trusted, or injected into the DOM.
 */
export function FormattedMessageContent({
  text,
  keyPrefix,
  className,
}: FormattedMessageContentProps) {
  const blocks = parseMarkdownBlocks(text, keyPrefix);
  if (blocks.length === 0) return null;
  return (
    <div className={cn("flex min-w-0 flex-col gap-3", className)}>{blocks.map(renderBlock)}</div>
  );
}
