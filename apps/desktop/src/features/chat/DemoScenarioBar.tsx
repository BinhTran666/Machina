import { AlertTriangle, Play, RotateCcw, StepForward, Zap } from "lucide-react";
import { Button } from "../../design-system/primitives";
import type { ScenarioSendMode } from "./conversation-types";

export type DemoPlaybackMode = "paced" | "stepped";

export type DemoScenarioBarProps = {
  readonly sendMode: ScenarioSendMode;
  readonly playbackMode: DemoPlaybackMode;
  readonly pendingStepCount: number;
  readonly canInjectLateChunk: boolean;
  readonly rejectedEventCount: number;
  readonly lastRejectedReason: string | null;
  readonly onSendModeChange: (mode: ScenarioSendMode) => void;
  readonly onPlaybackModeChange: (mode: DemoPlaybackMode) => void;
  readonly onStepNext: () => void;
  readonly onInjectLateChunk: () => void;
  readonly onResetSession: () => void;
};

const SEND_MODES: readonly { readonly value: ScenarioSendMode; readonly label: string }[] = [
  { value: "auto", label: "Auto" },
  { value: "tool_permission", label: "Tool permission" },
  { value: "long_stream", label: "Long stream" },
  { value: "known_failure", label: "Known failure" },
  { value: "uncertain_delivery", label: "Uncertain delivery" },
];

/** Explicit controls for exercising deterministic simulated agent scenarios in Demo mode. */
export function DemoScenarioBar({
  sendMode,
  playbackMode,
  pendingStepCount,
  canInjectLateChunk,
  rejectedEventCount,
  lastRejectedReason,
  onSendModeChange,
  onPlaybackModeChange,
  onStepNext,
  onInjectLateChunk,
  onResetSession,
}: DemoScenarioBarProps) {
  return (
    <section
      aria-label="Demo scenario controls"
      data-chat-scenario-bar
      className="shrink-0 border-b border-line-subtle bg-elevated px-3 py-2 text-xs text-fg"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium text-fg-muted">Scenario</span>
        <label className="flex items-center gap-1.5">
          <span className="sr-only">Next send scenario</span>
          <select
            data-chat-scenario-mode
            value={sendMode}
            onChange={(event) => {
              const found = SEND_MODES.find((item) => item.value === event.target.value);
              if (found) onSendModeChange(found.value);
            }}
            className="h-7 rounded-sm border border-line bg-canvas px-2 text-xs text-fg outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
          >
            {SEND_MODES.map((item) => (
              <option key={item.value} value={item.value}>
                {item.label}
              </option>
            ))}
          </select>
        </label>

        <div
          role="group"
          aria-label="Simulated playback mode"
          className="inline-flex items-center gap-1 rounded-sm border border-line-subtle bg-surface p-0.5"
        >
          <Button
            variant={playbackMode === "paced" ? "secondary" : "ghost"}
            size="xs"
            aria-pressed={playbackMode === "paced"}
            data-chat-playback-paced
            onClick={() => onPlaybackModeChange("paced")}
          >
            <Play aria-hidden />
            Paced
          </Button>
          <Button
            variant={playbackMode === "stepped" ? "secondary" : "ghost"}
            size="xs"
            aria-pressed={playbackMode === "stepped"}
            data-chat-playback-stepped
            onClick={() => onPlaybackModeChange("stepped")}
          >
            <StepForward aria-hidden />
            Stepped
          </Button>
        </div>

        {pendingStepCount > 0 && (
          <Button variant="outline" size="xs" data-chat-step-next onClick={onStepNext}>
            <StepForward aria-hidden />
            Next step ({pendingStepCount})
          </Button>
        )}

        <Button
          variant="outline"
          size="xs"
          data-chat-inject-late
          disabled={!canInjectLateChunk}
          onClick={onInjectLateChunk}
        >
          <Zap aria-hidden />
          Inject late chunk
        </Button>

        <Button variant="ghost" size="xs" data-chat-reset-session onClick={onResetSession}>
          <RotateCcw aria-hidden />
          Reset session
        </Button>
      </div>

      {rejectedEventCount > 0 && (
        <div
          role="status"
          aria-live="polite"
          data-chat-rejected-events={rejectedEventCount}
          className="mt-1.5 flex items-start gap-1.5 text-xs text-warning"
        >
          <AlertTriangle aria-hidden className="mt-0.5 size-3.5 shrink-0" />
          <span className="min-w-0 break-words">
            Rejected events: {rejectedEventCount}
            {lastRejectedReason ? ` — ${lastRejectedReason}` : ""}
          </span>
        </div>
      )}
    </section>
  );
}
