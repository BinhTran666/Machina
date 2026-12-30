import { AlertCircle, AlertTriangle, RefreshCw } from "lucide-react";
import type { KeyboardEvent } from "react";
import type {
  CatalogEntry,
  CatalogReply,
  ExecutionHost,
  ModelId,
  SessionError,
  SessionScope,
} from "../../../bindings/bindings";
import { cn } from "../../../design-system/cn";
import { Button, DelayedLoadingStatus } from "../../../design-system/primitives";
import type { ChatDensity } from "../conversation-types";
import type { AgentSelection } from "../session-contract";
import { assessCatalogEntry } from "./catalog-assessment";
import { formatSessionError } from "./catalog-labels";
import {
  type ExternalLoginState,
  type ExternalTerminalAction,
  formatExecutionHost,
  getProviderProfileMeta,
  type HostOption,
  isSameExecutionHost,
  type PickerResolutionNotice,
  toEntryKey,
  toExecutionHostKey,
} from "./catalog-types";
import { ExternalLoginPanel } from "./ExternalLoginPanel";
import { ModelEffortSection } from "./ModelEffortSection";
import { ProviderEntryRow } from "./ProviderEntryRow";

export type AgentPickerPanelProps = {
  readonly host: ExecutionHost;
  readonly hosts?: readonly HostOption[] | undefined;
  readonly onHostChange?: ((host: ExecutionHost) => void) | undefined;
  readonly density: ChatDensity;
  readonly constrained?: boolean | undefined;
  readonly loading: boolean;
  readonly visibleReply: CatalogReply | null;
  readonly visibleSelection: AgentSelection | null;
  readonly visibleError: SessionError | null;
  readonly chosenEntry: CatalogEntry | null;
  readonly chosenEntryKey: string | null;
  readonly resolutionNotice: PickerResolutionNotice | null;
  readonly login: ExternalLoginState;
  readonly activeSession?: Readonly<SessionScope> | null | undefined;
  readonly newSessionOnly: boolean;
  readonly discardedStaleCount: number;
  readonly externalTerminalAction?: ExternalTerminalAction | undefined;
  readonly className?: string | undefined;
  readonly onRefresh: () => void;
  readonly onSelectEntry: (entry: CatalogEntry) => void;
  readonly onStartLogin: (entry: CatalogEntry) => void;
  readonly onLoginRecheck: () => void;
  readonly onLoginCancel: () => void;
  readonly onLoginRetry: () => void;
  readonly onLoginDismiss: () => void;
  readonly onSelectModel: (modelId: ModelId) => void;
  readonly onSelectEffort: (effort: string | null) => void;
};

function handleRadioGroupKeyDown(event: KeyboardEvent<HTMLDivElement>) {
  if (!["ArrowDown", "ArrowUp", "ArrowRight", "ArrowLeft", "Home", "End"].includes(event.key)) {
    return;
  }
  const radios = Array.from(
    event.currentTarget.querySelectorAll<HTMLButtonElement>(
      "[data-agent-picker-select]:not(:disabled)",
    ),
  );
  if (radios.length === 0) return;
  const currentIndex = radios.findIndex((el) => el === document.activeElement);
  if (currentIndex === -1) return;
  event.preventDefault();
  const lastIndex = radios.length - 1;
  const nextIndex =
    event.key === "Home"
      ? 0
      : event.key === "End"
        ? lastIndex
        : event.key === "ArrowDown" || event.key === "ArrowRight"
          ? (currentIndex + 1) % radios.length
          : (currentIndex - 1 + radios.length) % radios.length;
  radios[nextIndex]?.focus();
}

/** Presentational panel body shared by popover and inline agent-picker modes. */
export function AgentPickerPanel({
  host,
  hosts,
  onHostChange,
  density,
  constrained = false,
  loading,
  visibleReply,
  visibleSelection,
  visibleError,
  chosenEntry,
  chosenEntryKey,
  resolutionNotice,
  login,
  activeSession,
  newSessionOnly,
  discardedStaleCount,
  externalTerminalAction,
  className,
  onRefresh,
  onSelectEntry,
  onStartLogin,
  onLoginRecheck,
  onLoginCancel,
  onLoginRetry,
  onLoginDismiss,
  onSelectModel,
  onSelectEffort,
}: AgentPickerPanelProps) {
  const hostKey = toExecutionHostKey(host);
  const hostLabel = formatExecutionHost(host);
  const panelPadding = density === "compact" ? "gap-2 p-2.5" : "gap-2.5 p-3";
  const showEntries = visibleReply !== null && visibleError === null;

  return (
    <div
      data-agent-picker-panel
      data-agent-picker-host={hostKey}
      data-agent-picker-stale-discarded={discardedStaleCount}
      data-density={density}
      className={cn(
        "@container flex w-full min-w-0 flex-col rounded-lg border border-line bg-surface text-fg",
        panelPadding,
        className,
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
          {hosts && hosts.length > 1 && onHostChange ? (
            <label className="flex min-w-0 items-center gap-1.5 text-xs">
              <span className="shrink-0 text-fg-muted">Host</span>
              <select
                data-agent-picker-host-select
                value={hostKey}
                onChange={(event) => {
                  const matched = hosts.find(
                    (item) => toExecutionHostKey(item.host) === event.target.value,
                  );
                  if (matched) onHostChange(matched.host);
                }}
                className="h-7 min-w-0 max-w-44 rounded-sm border border-line bg-canvas px-2 text-xs text-fg outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
              >
                {hosts.map((option) => (
                  <option
                    key={option.id}
                    value={toExecutionHostKey(option.host)}
                    className="bg-elevated text-fg"
                  >
                    {option.label ?? formatExecutionHost(option.host)}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <span className="rounded-sm border border-line-subtle bg-elevated px-1.5 py-0.5 text-xs font-medium text-fg">
              {hostLabel}
            </span>
          )}
        </div>
        <Button
          variant="outline"
          size="xs"
          data-agent-picker-refresh
          disabled={loading}
          onClick={onRefresh}
        >
          <RefreshCw aria-hidden />
          Refresh
        </Button>
      </div>

      {newSessionOnly && activeSession ? (
        <div
          data-agent-picker-new-session-notice
          className="rounded-md border border-line-subtle bg-elevated px-2.5 py-1.5 text-xs text-fg-muted"
        >
          Applies to new sessions only. Active session stays on{" "}
          <span className="font-medium text-fg">
            {formatExecutionHost(activeSession.host)} ·{" "}
            {getProviderProfileMeta(activeSession.providerId).displayName} · #
            {activeSession.profileId}
          </span>
          .
        </div>
      ) : null}

      {resolutionNotice &&
      (!chosenEntry?.capabilities.modelSelection ||
        resolutionNotice.reason === "host_changed" ||
        resolutionNotice.reason === "profile_unavailable") ? (
        <div
          role="alert"
          data-agent-picker-resolution-notice={resolutionNotice.reason}
          className="flex items-start gap-1.5 rounded-md border border-warning bg-elevated px-2.5 py-1.5 text-xs text-warning"
        >
          <AlertTriangle aria-hidden className="mt-0.5 size-3.5 shrink-0" />
          <span className="min-w-0 break-words">{resolutionNotice.message}</span>
        </div>
      ) : null}

      {loading && visibleReply === null ? (
        <div data-agent-picker-loading className="py-4">
          <DelayedLoadingStatus active label="Discovering host agents…" delayMs={200} />
        </div>
      ) : null}

      {visibleError && !loading ? (
        <div
          role="alert"
          data-agent-picker-error={visibleError}
          className="flex flex-col gap-2 rounded-md border border-error bg-elevated p-2.5 text-xs"
        >
          <p className="m-0 flex items-start gap-1.5 break-words text-error">
            <AlertCircle aria-hidden className="mt-0.5 size-3.5 shrink-0" />
            <span>{formatSessionError(visibleError)}</span>
          </p>
          <div className="flex justify-end">
            <Button variant="secondary" size="xs" data-agent-picker-retry onClick={onRefresh}>
              Retry
            </Button>
          </div>
        </div>
      ) : null}

      {showEntries && visibleReply.entries.length === 0 ? (
        <div
          data-agent-picker-empty
          className="rounded-md border border-line-subtle bg-canvas p-3 text-xs text-fg-muted"
        >
          <p className="m-0">
            No coding agents configured on {hostLabel}. Use Refresh to check again.
          </p>
        </div>
      ) : null}

      {showEntries && visibleReply.entries.length > 0 ? (
        <div
          role="radiogroup"
          aria-label={`Agents on ${hostLabel}`}
          onKeyDown={handleRadioGroupKeyDown}
          className={cn(
            "flex flex-col gap-2",
            constrained
              ? "max-h-[380px] scroll-p-2 overflow-y-auto overscroll-contain p-1.5 [scrollbar-width:thin]"
              : undefined,
          )}
        >
          {visibleReply.entries.map((entry) => {
            const entryKey = toEntryKey(entry);
            const firstEnabledKey = (() => {
              const found = visibleReply.entries.find(
                (item) => assessCatalogEntry(item).selectable,
              );
              return found ? toEntryKey(found) : null;
            })();
            const tabStopKey =
              chosenEntryKey !== null &&
              visibleSelection !== null &&
              visibleReply.entries.some(
                (item) =>
                  toEntryKey(item) === chosenEntryKey && assessCatalogEntry(item).selectable,
              )
                ? chosenEntryKey
                : firstEnabledKey;
            const isActiveSessionProfile =
              activeSession !== null &&
              activeSession !== undefined &&
              isSameExecutionHost(activeSession.host, visibleReply.query.host) &&
              activeSession.worktreeId === visibleReply.query.worktreeId &&
              activeSession.providerId === entry.providerId &&
              activeSession.profileId === entry.profileId;
            return (
              <ProviderEntryRow
                key={entryKey}
                entry={entry}
                density={density}
                selected={chosenEntryKey === entryKey && visibleSelection !== null}
                tabIndex={tabStopKey === entryKey ? 0 : -1}
                isActiveSessionProfile={isActiveSessionProfile}
                onSelect={onSelectEntry}
                onStartLogin={onStartLogin}
                onRecheck={onRefresh}
              />
            );
          })}
        </div>
      ) : null}

      {login.kind !== "idle" ? (
        <ExternalLoginPanel
          login={login}
          externalTerminalAction={externalTerminalAction}
          onRecheck={onLoginRecheck}
          onCancel={onLoginCancel}
          onRetry={onLoginRetry}
          onDismiss={onLoginDismiss}
        />
      ) : null}

      {showEntries && chosenEntry ? (
        <ModelEffortSection
          entry={chosenEntry}
          model={visibleSelection?.model ?? null}
          resolutionNotice={resolutionNotice}
          onSelectModel={onSelectModel}
          onSelectEffort={onSelectEffort}
        />
      ) : null}
    </div>
  );
}
