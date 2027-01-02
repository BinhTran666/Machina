import {
  ChevronDown,
  CornerDownLeft,
  ListPlus,
  Play,
  Square,
  Trash2,
  Undo2,
  X,
} from "lucide-react";
import type { AttachmentId, ModelOption, ModelSelection } from "../../../bindings/bindings";
import { Button } from "../../../design-system/primitives";
import "./chat-interaction.css";
import type {
  ComposerAttachmentOption,
  MessageComposerLiveControls,
  QueuedFollowUp,
} from "./live-session-types";

const QUEUE_STATUS_LABEL: Readonly<Record<QueuedFollowUp["status"], string>> = {
  waiting: "Waiting",
  submitting: "Sending",
  queued: "Queued",
  paused: "Paused",
  failed: "Failed",
};

export function LiveQueueStrip({
  items,
  paused,
  pauseReason,
  disabled = false,
  onResume,
  onRemove,
  onRestore,
}: {
  readonly items: readonly QueuedFollowUp[];
  readonly paused: boolean;
  readonly pauseReason: string | null;
  readonly disabled?: boolean | undefined;
  readonly onResume: () => void;
  readonly onRemove: (id: string) => void;
  readonly onRestore: (id: string) => void;
}) {
  if (items.length === 0) return null;
  return (
    <div
      data-chat-queue-strip
      className="chat-live-queue-strip flex min-w-0 flex-col gap-1.5 px-2.5 py-2 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-medium text-fg tabular-nums">
          Follow-up queue ({items.length}){paused ? " · Paused" : ""}
        </span>
        {paused ? (
          <Button
            variant="secondary"
            size="xs"
            data-chat-resume-queue
            disabled={disabled}
            onClick={onResume}
          >
            <Play aria-hidden />
            Resume queue
          </Button>
        ) : null}
      </div>
      {paused && pauseReason ? (
        <p className="m-0 break-words text-fg-muted">{pauseReason}</p>
      ) : null}
      <ul className="m-0 flex max-h-32 list-none flex-col gap-1 overflow-y-auto p-0">
        {items.map((item) => (
          <li
            key={item.id}
            data-chat-queue-item={item.id}
            data-chat-queue-status={item.status}
            className="flex min-w-0 flex-wrap items-center gap-2 rounded-sm border border-line-subtle bg-surface px-2 py-1"
          >
            <span className="chat-live-status-pill shrink-0 px-1.5 py-0.5 text-xs font-medium text-fg-muted">
              {QUEUE_STATUS_LABEL[item.status]}
            </span>
            <span className="min-w-0 flex-1 truncate text-fg" title={item.text}>
              {item.text}
            </span>
            <div className="flex shrink-0 items-center gap-1">
              <Button
                variant="ghost"
                size="icon-xs"
                data-chat-queue-restore={item.id}
                disabled={disabled}
                aria-label="Edit queued message in draft"
                title={disabled ? "Resynchronize session before editing queue" : "Edit in draft"}
                onClick={() => onRestore(item.id)}
              >
                <Undo2 aria-hidden className="size-3.5" />
              </Button>
              <Button
                variant="ghost"
                size="icon-xs"
                data-chat-queue-remove={item.id}
                disabled={disabled}
                aria-label="Remove queued message"
                title={disabled ? "Resynchronize session before removing" : "Remove"}
                onClick={() => onRemove(item.id)}
              >
                <Trash2 aria-hidden className="size-3.5" />
              </Button>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function LiveAttachmentBar({
  enabled,
  open,
  options,
  selected,
  onToggle,
}: {
  readonly enabled: boolean;
  readonly open: boolean;
  readonly options: readonly ComposerAttachmentOption[];
  readonly selected: readonly AttachmentId[];
  readonly onToggle: (id: AttachmentId) => void;
}) {
  if (!open && selected.length === 0) return null;

  return (
    <div data-chat-attachments className="flex min-w-0 flex-wrap items-center gap-1.5 px-3 pt-1.5">
      {selected.map((id) => {
        const option = options.find((item) => item.id === id);
        return (
          <span
            key={id}
            data-chat-attachment-chip={id}
            className="chat-live-attachment-chip inline-flex max-w-full items-center gap-1 rounded-sm px-1.5 py-0.5 text-xs"
          >
            <span className="truncate">{option?.label ?? id}</span>
            <button
              type="button"
              aria-label={`Remove attachment ${option?.label ?? id}`}
              title={`Remove attachment ${option?.label ?? id}`}
              onClick={() => onToggle(id)}
              className="inline-flex cursor-pointer items-center text-fg-muted hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
            >
              <X aria-hidden className="size-3" />
            </button>
          </span>
        );
      })}
      {open && enabled ? (
        <div
          role="group"
          aria-label="Available attachments"
          className="flex flex-wrap items-center gap-1"
        >
          {options.map((opt) => {
            const active = selected.includes(opt.id);
            return (
              <Button
                key={opt.id}
                variant={active ? "secondary" : "outline"}
                size="xs"
                aria-pressed={active}
                data-chat-attachment-option={opt.id}
                onClick={() => onToggle(opt.id)}
              >
                {opt.label}
              </Button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

export function LiveModelControls({
  enabled,
  effortEnabled,
  disabled = false,
  options,
  selected,
  onSelect,
}: {
  readonly enabled: boolean;
  readonly effortEnabled: boolean;
  readonly disabled?: boolean | undefined;
  readonly options: readonly ModelOption[];
  readonly selected: ModelSelection | null;
  readonly onSelect?: ((model: ModelSelection) => void) | undefined;
}) {
  if (!enabled || !onSelect || options.length === 0) return null;
  const activeOption = options.find((item) => item.modelId === selected?.modelId) ?? options[0];
  if (!activeOption) return null;
  const activeEffort =
    effortEnabled && selected?.effort !== null && selected?.effort !== undefined
      ? selected.effort
      : effortEnabled
        ? (activeOption.efforts[0] ?? "")
        : "";
  const controlClass = disabled
    ? "relative inline-flex max-w-[140px] items-center gap-1 rounded-md px-1.5 py-1 text-xs text-fg-muted opacity-50"
    : "relative inline-flex max-w-[140px] items-center gap-1 rounded-md px-1.5 py-1 text-xs text-fg-muted hover:text-fg focus-within:ring-2 focus-within:ring-focus-ring";
  const effortClass = disabled
    ? "relative inline-flex max-w-[100px] items-center gap-1 rounded-md px-1.5 py-1 text-xs text-fg-muted opacity-50"
    : "relative inline-flex max-w-[100px] items-center gap-1 rounded-md px-1.5 py-1 text-xs text-fg-muted hover:text-fg focus-within:ring-2 focus-within:ring-focus-ring";
  const selectClass = disabled
    ? "absolute inset-0 h-full w-full cursor-not-allowed opacity-0"
    : "absolute inset-0 h-full w-full cursor-pointer opacity-0";
  const disabledTitle = disabled ? "Resynchronize session before changing model" : undefined;

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1">
      <div className={controlClass} title={disabledTitle}>
        <span className="truncate">{activeOption.modelId}</span>
        <ChevronDown aria-hidden className="size-3.5 shrink-0" />
        <select
          data-chat-live-model-select
          aria-label="Model"
          disabled={disabled}
          title={disabledTitle}
          value={activeOption.modelId}
          onChange={(event) => {
            const nextOpt = options.find((opt) => opt.modelId === event.target.value);
            if (!nextOpt) return;
            onSelect({
              modelId: nextOpt.modelId,
              effort: effortEnabled ? (nextOpt.efforts[0] ?? null) : null,
            });
          }}
          className={selectClass}
        >
          {options.map((opt) => (
            <option key={opt.modelId} value={opt.modelId} className="bg-elevated text-fg">
              {opt.modelId}
            </option>
          ))}
        </select>
      </div>
      {effortEnabled && activeOption.efforts.length > 0 ? (
        <div className={effortClass} title={disabledTitle}>
          <span className="truncate">{activeEffort}</span>
          <ChevronDown aria-hidden className="size-3.5 shrink-0" />
          <select
            data-chat-live-effort-select
            aria-label="Reasoning effort"
            disabled={disabled}
            title={disabledTitle}
            value={activeEffort}
            onChange={(event) =>
              onSelect({ modelId: activeOption.modelId, effort: event.target.value })
            }
            className={selectClass}
          >
            {activeOption.efforts.map((effort) => (
              <option key={effort} value={effort} className="bg-elevated text-fg">
                {effort}
              </option>
            ))}
          </select>
        </div>
      ) : null}
    </div>
  );
}

export function LiveContextRing({
  used,
  limit,
}: {
  readonly used: number;
  readonly limit: number;
}) {
  const safeLimit = limit > 0 ? limit : 1;
  const pct = Math.min(1, Math.max(0, used / safeLimit));
  const circumference = 37.7;
  const dash = `${(pct * circumference).toFixed(1)} ${circumference}`;
  return (
    <span
      data-chat-context-usage
      className="inline-flex shrink-0 items-center gap-1 text-xs text-fg-muted tabular-nums"
      title={`Context usage: ${used} / ${limit}`}
    >
      <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden className="shrink-0">
        <circle
          cx="8"
          cy="8"
          r="6"
          fill="none"
          stroke="currentColor"
          strokeOpacity="0.3"
          strokeWidth="1.75"
        />
        <circle
          cx="8"
          cy="8"
          r="6"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
          strokeDasharray={dash}
          transform="rotate(-90 8 8)"
        />
      </svg>
      <span>{Math.round(pct * 100)}%</span>
    </span>
  );
}

export function LiveActiveTurnActions({
  liveControls,
  hasInput,
  onStop,
}: {
  readonly liveControls: MessageComposerLiveControls;
  readonly hasInput: boolean;
  readonly onStop: () => void;
}) {
  const unavailable =
    liveControls.connectionStatus === "stale" || liveControls.connectionStatus === "disconnected";
  const followUpDisabled = unavailable || !hasInput;
  return (
    <div className="flex shrink-0 flex-nowrap items-center gap-1">
      {liveControls.capabilities.steer ? (
        <Button
          variant="secondary"
          size="sm"
          data-chat-steer
          disabled={followUpDisabled || liveControls.canSteerActiveTurn === false}
          onClick={liveControls.onSteerTurn}
        >
          <CornerDownLeft aria-hidden />
          Steer
        </Button>
      ) : null}
      {liveControls.capabilities.queue ? (
        <Button
          variant="outline"
          size="sm"
          data-chat-queue
          disabled={followUpDisabled}
          onClick={liveControls.onQueueFollowUp}
        >
          <ListPlus aria-hidden />
          Queue
        </Button>
      ) : null}
      <Button
        variant="outline"
        size="sm"
        data-chat-stop
        disabled={liveControls.stopPending || unavailable}
        aria-label="Stop response"
        title="Stop response"
        onClick={onStop}
      >
        <Square aria-hidden />
        {liveControls.stopPending ? "Stopping…" : "Stop"}
      </Button>
    </div>
  );
}
