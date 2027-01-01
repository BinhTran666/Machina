import { ArrowUp, ChevronDown, Mic, Paperclip, Shield, Square } from "lucide-react";
import type { ReactNode } from "react";
import { Button, DelayedLoadingStatus } from "../../design-system/primitives";
import type { SessionPhase, SimulatedModelOption, SubmissionNotice } from "./conversation-types";
import {
  LiveActiveTurnActions,
  LiveContextRing,
  LiveModelControls,
} from "./interaction/ComposerLiveControls";
import type { MessageComposerLiveControls } from "./interaction/live-session-types";

const SEND_BUTTON_PRIMARY_CLASS =
  "inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full bg-accent text-accent-fg transition-[opacity,scale] duration-[var(--duration-press)] ease-out active:scale-[0.97] motion-reduce:transition-none motion-reduce:active:scale-100 outline-none hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-offset-2 focus-visible:ring-offset-canvas";

const SEND_BUTTON_DEMOTED_CLASS =
  "inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full border border-line bg-secondary text-secondary-fg transition-[color,background-color,border-color,scale] duration-[var(--duration-press)] ease-out active:scale-[0.97] disabled:cursor-not-allowed disabled:opacity-45 disabled:active:scale-100 motion-reduce:transition-none motion-reduce:active:scale-100 outline-none hover:enabled:bg-elevated focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-offset-2 focus-visible:ring-offset-canvas";

function ComposerTurnStatus({ phase }: { readonly phase: SessionPhase }) {
  if (phase.kind === "sending") {
    return <DelayedLoadingStatus active label="Sending…" delayMs={200} />;
  }
  if (phase.kind === "streaming") {
    return <DelayedLoadingStatus active label="Streaming…" delayMs={200} />;
  }
  if (phase.kind === "waiting_for_permission") {
    return (
      <span className="block truncate text-xs text-warning" title="Waiting for response">
        Waiting…
      </span>
    );
  }
  return null;
}

function DemoContextUsageRing() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden className="shrink-0 text-fg-muted">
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
        strokeDasharray="11 38"
        transform="rotate(-90 8 8)"
      />
    </svg>
  );
}

export type ComposerControlsRowProps = {
  readonly phase: SessionPhase;
  readonly notice: SubmissionNotice;
  readonly activeTurn: boolean;
  readonly hasInput?: boolean | undefined;
  readonly models?: readonly SimulatedModelOption[] | undefined;
  readonly selectedModelId?: string | undefined;
  readonly onSelectModel?: ((modelId: string) => void) | undefined;
  readonly pickerSlot?: ReactNode | undefined;
  readonly liveControls?: MessageComposerLiveControls | undefined;
  readonly attachmentsOpen?: boolean | undefined;
  readonly onToggleAttachmentsOpen?: (() => void) | undefined;
  readonly onSubmit: () => void;
  readonly onStop: () => void;
};

/** Bottom action row inside the composer card for both live and simulated sessions. */
export function ComposerControlsRow({
  phase,
  notice,
  activeTurn,
  hasInput = true,
  models,
  selectedModelId,
  onSelectModel,
  pickerSlot,
  liveControls,
  attachmentsOpen = false,
  onToggleAttachmentsOpen,
  onSubmit,
  onStop,
}: ComposerControlsRowProps) {
  const showDemoModelSelector =
    !liveControls && models !== undefined && models.length > 0 && onSelectModel !== undefined;
  const resolvedModelId = selectedModelId ?? models?.[0]?.id ?? "";
  const activeModel = models?.find((model) => model.id === resolvedModelId) ?? models?.[0];
  const connectionUnavailable =
    liveControls?.connectionStatus === "stale" || liveControls?.connectionStatus === "disconnected";
  const demoteSend = notice.kind === "known_failure" || connectionUnavailable;
  const showLeftStatusInline = !liveControls || !activeTurn;

  const leftTools = (
    <div className="flex min-w-0 max-w-full flex-nowrap items-center gap-0.5">
      {liveControls?.capabilities.attachments ? (
        <Button
          variant={attachmentsOpen ? "secondary" : "ghost"}
          size="icon-sm"
          data-chat-attachments-toggle
          disabled={liveControls.availableAttachments.length === 0 || connectionUnavailable}
          aria-expanded={attachmentsOpen}
          aria-label="Add attachment"
          title="Add attachment"
          onClick={onToggleAttachmentsOpen}
        >
          <Paperclip aria-hidden className="size-4" />
        </Button>
      ) : null}
      {pickerSlot ? (
        <div data-chat-picker-slot className="min-w-0 max-w-full">
          {pickerSlot}
        </div>
      ) : null}
      {!liveControls && (
        <>
          <Button
            variant="ghost"
            size="icon-sm"
            disabled
            aria-label="Add attachment (not supported in demo)"
            title="Attachments are unavailable in the local demo"
          >
            <Paperclip aria-hidden className="size-4" />
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            disabled
            aria-label="Permission policy (simulated)"
            title="Permissions are simulated per request in this demo"
          >
            <Shield aria-hidden className="size-4" />
          </Button>
        </>
      )}
    </div>
  );

  const modelControls = liveControls ? (
    <LiveModelControls
      enabled={liveControls.capabilities.modelSelection}
      effortEnabled={liveControls.capabilities.effort}
      disabled={connectionUnavailable}
      options={liveControls.modelOptions}
      selected={liveControls.selectedModel}
      onSelect={liveControls.onSelectModel}
    />
  ) : (
    showDemoModelSelector &&
    activeModel && (
      <div className="relative inline-flex max-w-[240px] items-center gap-1 rounded-md px-1.5 py-1 text-xs text-fg-muted hover:text-fg focus-within:ring-2 focus-within:ring-focus-ring">
        <span className="truncate">
          {activeModel.label} · {activeModel.effortLabel}
        </span>
        <ChevronDown aria-hidden className="size-3.5 shrink-0" />
        <select
          data-chat-model-select
          aria-label="Simulated model"
          value={resolvedModelId}
          onChange={(event) => onSelectModel(event.target.value)}
          className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
        >
          {models.map((model) => (
            <option key={model.id} value={model.id} className="bg-elevated text-fg">
              {model.label} · {model.effortLabel}
            </option>
          ))}
        </select>
      </div>
    )
  );

  const contextControl = liveControls ? (
    liveControls.capabilities.context && liveControls.contextUsage ? (
      <LiveContextRing
        used={liveControls.contextUsage.used}
        limit={liveControls.contextUsage.limit}
      />
    ) : null
  ) : (
    <DemoContextUsageRing />
  );

  const primaryAction = activeTurn ? (
    liveControls ? (
      <LiveActiveTurnActions liveControls={liveControls} hasInput={hasInput} onStop={onStop} />
    ) : (
      <Button
        variant="outline"
        size="sm"
        data-chat-stop
        aria-label="Stop response"
        title="Stop response"
        onClick={onStop}
      >
        <Square aria-hidden />
        Stop
      </Button>
    )
  ) : (
    <button
      type="button"
      data-chat-send
      disabled={connectionUnavailable}
      aria-label="Send message"
      title={connectionUnavailable ? "Resynchronize session before sending" : "Send message"}
      onClick={onSubmit}
      className={demoteSend ? SEND_BUTTON_DEMOTED_CLASS : SEND_BUTTON_PRIMARY_CLASS}
    >
      <ArrowUp aria-hidden className="size-4" />
    </button>
  );

  if (!showLeftStatusInline) {
    return (
      <div className="flex min-w-0 flex-col gap-1.5 px-2.5 pt-1 pb-2.5 @md:flex-row @md:flex-wrap @md:items-center @md:justify-between">
        <div className="flex min-w-0 items-center justify-between gap-2 @md:flex-1">
          {leftTools}
          <div className="flex min-w-0 items-center justify-end gap-1.5">
            {modelControls}
            {contextControl}
          </div>
        </div>
        <div className="flex min-w-0 items-center justify-between gap-2 @md:w-auto @md:justify-end">
          <div className="min-w-0 flex-1 overflow-hidden px-1 @md:flex-none">
            <ComposerTurnStatus phase={phase} />
          </div>
          {primaryAction}
        </div>
      </div>
    );
  }

  return (
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 px-2.5 pt-1 pb-2.5">
      <div className="flex max-w-full min-w-fit flex-wrap items-center gap-1">
        {leftTools}
        <div className="min-w-0 px-1">
          <ComposerTurnStatus phase={phase} />
        </div>
      </div>
      <div className="ml-auto flex min-w-0 max-w-full flex-wrap items-center justify-end gap-1.5">
        {modelControls}
        {contextControl}
        {!liveControls && (
          <Button
            variant="ghost"
            size="icon-sm"
            disabled
            aria-label="Voice input (not supported in demo)"
            title="Voice input is unavailable in the local demo"
          >
            <Mic aria-hidden className="size-4" />
          </Button>
        )}
        {primaryAction}
      </div>
    </div>
  );
}
