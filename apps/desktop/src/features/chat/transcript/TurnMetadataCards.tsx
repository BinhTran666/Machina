import {
  AlertTriangle,
  FileText,
  Gauge,
  Image as ImageIcon,
  Layers,
  ListChecks,
  Paperclip,
  ShieldAlert,
  ShieldCheck,
  ShieldOff,
  ShieldX,
} from "lucide-react";
import type { ToolStatus } from "../../../bindings/bindings";
import { cn } from "../../../design-system/cn";
import { LoadingSpinner, TruncatedLabel } from "../../../design-system/primitives";
import type {
  ProjectedChildTask,
  ProjectedReceipt,
  ProjectedReceiptStatus,
  TranscriptAttachment,
} from "./transcript-projection";

const RECEIPT_STATUS_META: Readonly<
  Record<ProjectedReceiptStatus, { readonly label: string; readonly className: string }>
> = {
  allowOnce: { label: "Allowed once", className: "text-positive" },
  deny: { label: "Denied", className: "text-error" },
  dismiss: { label: "Dismissed", className: "text-warning" },
  resolved: { label: "Answered", className: "text-positive" },
  expired: { label: "No longer actionable", className: "text-fg-muted" },
};

const CHILD_STATUS_META: Readonly<
  Record<ToolStatus, { readonly label: string; readonly className: string }>
> = {
  pending: { label: "Pending", className: "text-fg-muted" },
  running: { label: "Running", className: "text-info" },
  completed: { label: "Completed", className: "text-positive" },
  denied: { label: "Denied", className: "text-error" },
  failed: { label: "Failed", className: "text-error" },
  cancelled: { label: "Cancelled", className: "text-fg-muted" },
};

function AttachmentIcon({ kind }: { readonly kind: TranscriptAttachment["kind"] }) {
  if (kind === "image") {
    return <ImageIcon aria-hidden className="size-3.5 shrink-0 text-fg-muted" />;
  }
  if (kind === "file" || kind === "text") {
    return <FileText aria-hidden className="size-3.5 shrink-0 text-fg-muted" />;
  }
  return <Paperclip aria-hidden className="size-3.5 shrink-0 text-fg-muted" />;
}

export function TurnAttachmentsStrip({
  attachments,
}: {
  readonly attachments: readonly TranscriptAttachment[];
}) {
  if (attachments.length === 0) return null;
  return (
    <ul
      data-transcript-attachments
      aria-label="Turn attachments"
      className="m-0 flex list-none flex-wrap gap-1.5 p-0"
    >
      {attachments.map((att) => (
        <li
          key={att.id}
          className="flex min-w-0 max-w-full items-center gap-1.5 rounded-sm border border-line-subtle bg-elevated px-2 py-0.5 text-xs text-fg"
        >
          <AttachmentIcon kind={att.kind} />
          <span className="min-w-0 max-w-44">
            <TruncatedLabel text={att.label} />
          </span>
          {att.sizeLabel ? (
            <span className="shrink-0 font-mono text-fg-muted tabular-nums">{att.sizeLabel}</span>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

export function TurnPlanCard({ steps }: { readonly steps: readonly string[] }) {
  if (steps.length === 0) return null;
  const counts = new Map<string, number>();
  return (
    <section
      data-transcript-plan
      aria-label="Execution plan"
      className="flex min-w-0 flex-col gap-2 rounded-md border border-line-subtle bg-surface px-3 py-2.5"
    >
      <div className="flex items-center gap-1.5 text-xs font-semibold text-fg">
        <ListChecks aria-hidden className="size-3.5 shrink-0 text-fg-muted" />
        <span>Plan</span>
      </div>
      <ol className="m-0 flex list-none flex-col gap-1.5 p-0 text-xs text-fg">
        {steps.map((step, index) => {
          const seen = (counts.get(step) ?? 0) + 1;
          counts.set(step, seen);
          const key = JSON.stringify([step, seen]);
          return (
            <li key={key} className="flex min-w-0 items-baseline gap-2">
              <span className="w-5 shrink-0 text-right font-mono text-fg-muted tabular-nums">
                {index + 1}.
              </span>
              <span className="min-w-0 break-words">{step}</span>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

export function TurnContextMeter({
  used,
  limit,
}: {
  readonly used: number;
  readonly limit: number;
}) {
  const hasLimit = limit > 0;
  const percent = hasLimit ? Math.min(100, Math.round((used / limit) * 100)) : 0;
  return (
    <div
      data-transcript-context
      className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5 rounded-md border border-line-subtle bg-surface px-3 py-1.5 text-xs"
    >
      <span className="inline-flex items-center gap-1.5 text-fg-muted">
        <Gauge aria-hidden className="size-3.5 shrink-0" />
        <span>Context</span>
      </span>
      <span className="font-mono text-fg tabular-nums">
        {hasLimit ? `${used} / ${limit} tokens (${percent}%)` : `${used} tokens used`}
      </span>
      {hasLimit ? (
        <div
          role="progressbar"
          aria-label="Context usage"
          aria-valuemin={0}
          aria-valuemax={limit}
          aria-valuenow={Math.min(used, limit)}
          className="h-1.5 min-w-20 flex-1 overflow-hidden rounded-full bg-elevated"
        >
          <div
            className="h-full rounded-full bg-accent transition-[width] duration-[var(--duration-fast)] ease-out"
            style={{ width: `${percent}%` }}
          />
        </div>
      ) : null}
    </div>
  );
}

export function TurnChildWorkCard({ tasks }: { readonly tasks: readonly ProjectedChildTask[] }) {
  if (tasks.length === 0) return null;
  return (
    <section
      data-transcript-child-work
      aria-label="Child tasks"
      className="flex min-w-0 flex-col gap-1.5 rounded-md border border-line-subtle bg-surface px-3 py-2"
    >
      <div className="flex items-center gap-1.5 text-xs font-semibold text-fg">
        <Layers aria-hidden className="size-3.5 shrink-0 text-fg-muted" />
        <span>Child work</span>
      </div>
      <ul className="m-0 flex list-none flex-col gap-1 p-0">
        {tasks.map((task) => {
          const meta = CHILD_STATUS_META[task.status];
          return (
            <li
              key={task.taskId}
              data-transcript-child-task={task.taskId}
              data-child-status={task.status}
              className="flex min-w-0 items-center justify-between gap-2 text-xs"
            >
              <span className="min-w-0 flex-1 text-fg">
                <TruncatedLabel text={task.title} />
              </span>
              <span
                className={cn(
                  "inline-flex shrink-0 items-center gap-1.5 font-medium",
                  meta.className,
                )}
              >
                {task.status === "running" ? (
                  <LoadingSpinner label={`Running ${task.title}`} />
                ) : null}
                <span>{meta.label}</span>
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function ReceiptIcon({ status }: { readonly status: ProjectedReceiptStatus }) {
  if (status === "allowOnce" || status === "resolved") {
    return <ShieldCheck aria-hidden className="size-3.5 shrink-0 text-positive" />;
  }
  if (status === "deny") return <ShieldX aria-hidden className="size-3.5 shrink-0 text-error" />;
  if (status === "dismiss") {
    return <ShieldAlert aria-hidden className="size-3.5 shrink-0 text-warning" />;
  }
  return <ShieldOff aria-hidden className="size-3.5 shrink-0 text-fg-muted" />;
}

/** Read-only audit receipt preserved across reloads; never renders interactive controls. */
export function TurnReceiptRow({ receipt }: { readonly receipt: ProjectedReceipt }) {
  const status = RECEIPT_STATUS_META[receipt.status];
  return (
    <div
      data-transcript-receipt={receipt.kind}
      data-transcript-receipt-status={receipt.status}
      className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-md border border-line-subtle bg-surface px-3 py-1.5 text-xs"
    >
      <div className="flex min-w-0 flex-1 items-start gap-2">
        <span className="mt-0.5 flex shrink-0">
          <ReceiptIcon status={receipt.status} />
        </span>
        {receipt.kind === "permission" ? (
          <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <span
              data-transcript-receipt-action
              className="min-w-0 max-w-full font-medium text-fg [overflow-wrap:anywhere]"
            >
              {receipt.action}
            </span>
            <span
              data-transcript-receipt-target
              className="min-w-0 max-w-full font-mono text-fg-muted"
            >
              <TruncatedLabel text={receipt.target} />
            </span>
          </div>
        ) : (
          <span className="min-w-0 break-words text-fg">{receipt.prompt}</span>
        )}
      </div>
      <span data-transcript-receipt-badge className={cn("shrink-0 font-medium", status.className)}>
        {status.label}
      </span>
    </div>
  );
}

export function UnknownUpdateNotice({ rawKind }: { readonly rawKind: string }) {
  return (
    <div
      data-transcript-unknown-update={rawKind}
      className="flex min-w-0 items-center gap-2 rounded-md border border-line-subtle bg-elevated px-3 py-1.5 text-xs text-fg-muted"
    >
      <AlertTriangle aria-hidden className="size-3.5 shrink-0 text-warning" />
      <span className="min-w-0 break-words">Unsupported update: {rawKind}</span>
    </div>
  );
}
