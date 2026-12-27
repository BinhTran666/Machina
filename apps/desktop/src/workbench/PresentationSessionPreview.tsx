import {
  ArrowUp,
  ChevronDown,
  Copy,
  FileCode2,
  Folder,
  GitBranch,
  Mic,
  Plus,
  RotateCcw,
  ShieldCheck,
  ThumbsDown,
} from "lucide-react";
import { cn } from "../design-system/cn";
import { resolvePreviewScript } from "./presentation-scripts";

export type PresentationSessionPreviewProps = {
  worktreeId: string;
  sessionId: string;
  repoLabel?: string;
  branch?: string;
  demoLabel?: string;
};

function keyedLines(lines: readonly string[]) {
  const seen = new Map<string, number>();
  return lines.map((line) => {
    const count = (seen.get(line) ?? 0) + 1;
    seen.set(line, count);
    const prefix = line[0] === "+" || line[0] === "-" ? line[0] : " ";
    return { key: `${line}#${count}`, prefix, text: line.slice(1) };
  });
}

function ActionIcon({
  label,
  children,
}: {
  readonly label: string;
  readonly children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      disabled
      aria-label={label}
      title={`${label} (unavailable in preview)`}
      className="flex size-6 cursor-not-allowed items-center justify-center rounded-sm text-fg-muted opacity-70"
    >
      {children}
    </button>
  );
}

export function PresentationSessionPreview({
  worktreeId,
  sessionId,
  repoLabel,
  branch,
  demoLabel = "Preview only",
}: PresentationSessionPreviewProps) {
  const script = resolvePreviewScript(worktreeId, sessionId);
  const diffRows = keyedLines(script.diff);
  const footerRepo = repoLabel ?? worktreeId;
  const footerBranch = branch ?? `${worktreeId}/${sessionId}`;

  return (
    <div
      data-slot="presentation-session-preview"
      className="@container flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-chat-canvas text-fg"
    >
      <div
        data-slot="workbench-center-scroll"
        className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-5 py-5"
      >
        <div className="mx-auto flex w-full max-w-2xl flex-col gap-4">
          <div className="flex justify-end">
            <div className="max-w-[85%] rounded-xl bg-elevated px-3.5 py-2 text-sm leading-relaxed text-fg">
              {script.prompt}
            </div>
          </div>

          <article className="flex flex-col gap-2.5">
            <div className="flex items-center gap-2 text-xs text-fg-muted">
              <span aria-hidden="true" className={cn("size-2 shrink-0 rounded-full", script.dot)} />
              <span className="font-medium text-fg">{script.agent}</span>
              <span className="tabular-nums">{script.time}</span>
            </div>
            <p className="m-0 text-sm leading-relaxed text-fg-muted">{script.intro}</p>
            <h3 className="m-0 text-sm font-semibold text-fg">{script.heading}</h3>
            <ol className="m-0 flex list-decimal flex-col gap-1.5 pl-5 text-sm leading-relaxed text-fg">
              {script.steps.map(([code, note]) => (
                <li key={code}>
                  <code className="rounded-xs bg-elevated px-1.5 py-0.5 font-mono text-xs text-fg">
                    {code}
                  </code>{" "}
                  <span className="text-fg-muted">{note}</span>
                </li>
              ))}
            </ol>
          </article>

          <figure className="m-0 overflow-hidden rounded-lg border border-line-subtle bg-chat-composer">
            <figcaption className="flex items-center justify-between gap-2 border-b border-line-subtle px-3 py-1.5 text-xs">
              <span className="flex min-w-0 items-center gap-1.5 font-mono text-fg-muted">
                <FileCode2 className="size-3.5 shrink-0" aria-hidden="true" />
                <span className="truncate">{script.file}</span>
              </span>
              <span className="flex shrink-0 items-center gap-1.5 font-mono tabular-nums">
                <span className="text-diff-add-fg">{`+${script.stats[0]}`}</span>
                <span className="text-diff-del-fg">{`-${script.stats[1]}`}</span>
              </span>
            </figcaption>
            <pre className="m-0 overflow-x-auto py-2 font-mono text-xs leading-5">
              {diffRows.map((row) => (
                <div
                  key={row.key}
                  className={cn(
                    "flex gap-3 px-3 whitespace-pre",
                    row.prefix === "+" && "bg-diff-add-bg text-diff-add-fg",
                    row.prefix === "-" && "bg-diff-del-bg text-diff-del-fg",
                    row.prefix === " " && "text-fg-muted",
                  )}
                >
                  <span aria-hidden="true" className="w-3 shrink-0 select-none">
                    {row.prefix}
                  </span>
                  <code>{row.text}</code>
                </div>
              ))}
            </pre>
          </figure>

          {script.followUp && script.reply ? (
            <>
              <div className="flex justify-end">
                <div className="max-w-[85%] rounded-xl bg-elevated px-3.5 py-2 text-sm leading-relaxed text-fg">
                  {script.followUp}
                </div>
              </div>

              <article className="flex flex-col gap-2">
                <p className="m-0 text-sm leading-relaxed text-fg">{script.reply}</p>
                <div className="flex items-center gap-0.5 pt-0.5">
                  <ActionIcon label="Copy response">
                    <Copy className="size-3.5 shrink-0" aria-hidden="true" />
                  </ActionIcon>
                  <ActionIcon label="Retry turn">
                    <RotateCcw className="size-3.5 shrink-0" aria-hidden="true" />
                  </ActionIcon>
                  <ActionIcon label="Mark unhelpful">
                    <ThumbsDown className="size-3.5 shrink-0" aria-hidden="true" />
                  </ActionIcon>
                  <ActionIcon label="Scroll to prompt">
                    <ArrowUp className="size-3.5 shrink-0" aria-hidden="true" />
                  </ActionIcon>
                  <span className="ml-1.5 text-xs text-fg-muted tabular-nums">
                    {script.replyTime ?? script.time}
                  </span>
                </div>
              </article>
            </>
          ) : (
            <div className="flex items-center gap-0.5 pt-0.5">
              <ActionIcon label="Copy response">
                <Copy className="size-3.5 shrink-0" aria-hidden="true" />
              </ActionIcon>
              <ActionIcon label="Retry turn">
                <RotateCcw className="size-3.5 shrink-0" aria-hidden="true" />
              </ActionIcon>
              <ActionIcon label="Mark unhelpful">
                <ThumbsDown className="size-3.5 shrink-0" aria-hidden="true" />
              </ActionIcon>
              <ActionIcon label="Scroll to prompt">
                <ArrowUp className="size-3.5 shrink-0" aria-hidden="true" />
              </ActionIcon>
              <span className="ml-1.5 text-xs text-fg-muted tabular-nums">{script.time}</span>
            </div>
          )}
        </div>
      </div>

      <div className="shrink-0 px-5 pt-1 pb-2">
        <div
          data-slot="presentation-composer"
          className="rounded-xl border border-line-subtle bg-chat-composer px-3.5 pt-2.5 pb-2"
        >
          <div className="text-sm text-fg-muted">Ask anything in this workspace…</div>
          <div className="mt-4 flex items-center justify-between gap-2">
            <div className="flex items-center gap-1">
              <ActionIcon label="Attach file">
                <Plus className="size-3.5 shrink-0" aria-hidden="true" />
              </ActionIcon>
              <ActionIcon label="Permission mode">
                <ShieldCheck className="size-3.5 shrink-0" aria-hidden="true" />
              </ActionIcon>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled
                aria-label="Select model"
                title="Select model (unavailable in preview)"
                className="hidden cursor-not-allowed items-center gap-1 rounded-sm px-1.5 py-0.5 text-xs text-fg-muted opacity-60 @sm:inline-flex"
              >
                <span className="whitespace-nowrap">machina-pro · High</span>
                <ChevronDown className="size-3 shrink-0" aria-hidden="true" />
              </button>
              <span
                aria-hidden="true"
                className="size-3.5 shrink-0 rounded-full border-2 border-line-divider border-t-fg-muted"
              />
              <ActionIcon label="Voice input">
                <Mic className="size-3.5 shrink-0" aria-hidden="true" />
              </ActionIcon>
              <button
                type="button"
                disabled
                aria-label="Send message"
                title="Send message (unavailable in preview)"
                className="flex size-7 cursor-not-allowed items-center justify-center rounded-full border border-line-subtle bg-elevated text-fg-muted opacity-55"
              >
                <ArrowUp className="size-3.5 shrink-0" aria-hidden="true" />
              </button>
            </div>
          </div>
        </div>
      </div>

      <div className="flex shrink-0 items-center justify-between gap-2 overflow-hidden px-5 pb-2.5 text-xs text-fg-muted">
        <div className="flex min-w-0 items-center gap-3 overflow-hidden">
          <span className="inline-flex min-w-0 items-center gap-1.5">
            <Folder className="size-3 shrink-0" aria-hidden="true" />
            <span className="truncate">{footerRepo}</span>
          </span>
          <span className="hidden min-w-0 max-w-52 items-center gap-1 font-mono @sm:inline-flex">
            <GitBranch className="size-3 shrink-0" aria-hidden="true" />
            <span className="truncate">{footerBranch}</span>
          </span>
        </div>
        <span className="shrink-0 whitespace-nowrap">{demoLabel}</span>
      </div>
    </div>
  );
}
