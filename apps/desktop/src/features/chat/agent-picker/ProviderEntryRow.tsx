import { LogIn, RefreshCw } from "lucide-react";
import type { CatalogEntry } from "../../../bindings/bindings";
import { cn } from "../../../design-system/cn";
import { Button, TruncatedLabel } from "../../../design-system/primitives";
import type { ChatDensity } from "../conversation-types";
import { assessCatalogEntry } from "./catalog-assessment";
import { formatAccountStateLabel, formatAvailabilityLabel } from "./catalog-labels";
import { getProviderProfileMeta, toEntryKey } from "./catalog-types";

export type ProviderEntryRowProps = {
  readonly entry: CatalogEntry;
  readonly density: ChatDensity;
  readonly selected: boolean;
  readonly tabIndex: 0 | -1;
  readonly isActiveSessionProfile: boolean;
  readonly onSelect: (entry: CatalogEntry) => void;
  readonly onStartLogin: (entry: CatalogEntry) => void;
  readonly onRecheck: () => void;
};

function availabilityToneClass(status: CatalogEntry["installation"]): string {
  switch (status) {
    case "ready":
      return "text-positive";
    case "missing":
    case "incompatible":
    case "unavailable":
      return "text-error";
    case "unsupported":
    case "unverified":
      return "text-warning";
    default: {
      const _exhaustive: never = status;
      return String(_exhaustive);
    }
  }
}

function accountToneClass(state: CatalogEntry["account"]): string {
  switch (state) {
    case "signedIn":
      return "text-positive";
    case "signedOut":
      return "text-error";
    case "pending":
    case "unsupported":
    case "unknown":
      return "text-warning";
    default: {
      const _exhaustive: never = state;
      return String(_exhaustive);
    }
  }
}

/** One provider/profile row keeping CLI, account, and adapter status independent. */
export function ProviderEntryRow({
  entry,
  density,
  selected,
  tabIndex,
  isActiveSessionProfile,
  onSelect,
  onStartLogin,
  onRecheck,
}: ProviderEntryRowProps) {
  const meta = getProviderProfileMeta(entry.providerId);
  const assessment = assessCatalogEntry(entry);
  const key = toEntryKey(entry);
  const canGuideLogin =
    meta.loginCommand !== null &&
    entry.installation === "ready" &&
    (entry.account === "signedOut" ||
      entry.account === "unsupported" ||
      entry.account === "unknown" ||
      entry.adapterAccount === "signedOut");
  const showRecheck = assessment.status !== "ready" || assessment.adapterUnverified;
  const sourceLabel = entry.source === "builtIn" ? "Built-in" : "External";
  const rowDensityClass = density === "compact" ? "gap-1.5 p-2" : "gap-2 p-2.5";

  return (
    <div
      data-agent-picker-entry={key}
      data-agent-picker-status={assessment.status}
      className={cn(
        "@container flex flex-col rounded-md border text-xs transition-colors",
        rowDensityClass,
        selected ? "border-accent bg-elevated" : "border-line-subtle bg-surface",
      )}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <button
          type="button"
          role="radio"
          aria-checked={selected}
          tabIndex={assessment.selectable ? tabIndex : -1}
          disabled={!assessment.selectable}
          data-agent-picker-select={key}
          onClick={() => onSelect(entry)}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-sm px-1 py-0.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-inset disabled:cursor-not-allowed disabled:opacity-60"
        >
          <span
            aria-hidden
            className={cn(
              "flex size-3.5 shrink-0 items-center justify-center rounded-full border",
              selected
                ? "border-accent bg-accent"
                : assessment.selectable
                  ? "border-fg-muted bg-canvas"
                  : "border-line bg-canvas",
            )}
          >
            {selected ? <span className="size-1.5 rounded-full bg-accent-fg" /> : null}
          </span>
          <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1.5 gap-y-0.5">
            <span className="min-w-0 font-semibold text-fg">
              <TruncatedLabel text={meta.displayName} />
            </span>
            <span className="min-w-0 text-fg-muted">
              <TruncatedLabel text={entry.profileLabel} />
            </span>
            <span className="shrink-0 font-mono text-fg-muted tabular-nums">
              #{entry.profileId}
            </span>
          </span>
        </button>

        <div className="flex shrink-0 flex-wrap items-center gap-1">
          <span className="rounded-sm border border-line-subtle bg-canvas px-1.5 py-0.5 text-fg-muted">
            {meta.kindLabel}
          </span>
          {isActiveSessionProfile ? (
            <span className="rounded-sm border border-line bg-canvas px-1.5 py-0.5 font-medium text-fg">
              Active
            </span>
          ) : null}
        </div>
      </div>

      <dl className="m-0 grid grid-cols-1 gap-x-3 gap-y-1 px-1 @sm:grid-cols-3">
        <div className="flex items-center justify-between gap-2 @sm:flex-col @sm:items-start @sm:gap-0.5">
          <dt className="text-fg-muted">CLI</dt>
          <dd className="m-0 min-w-0 font-medium">
            <span className={availabilityToneClass(entry.installation)}>
              {formatAvailabilityLabel(entry.installation)}
            </span>
            {entry.cliVersion ? (
              <span className="ml-1 font-mono text-fg-muted tabular-nums">{entry.cliVersion}</span>
            ) : null}
          </dd>
        </div>

        <div className="flex items-center justify-between gap-2 @sm:flex-col @sm:items-start @sm:gap-0.5">
          <dt className="text-fg-muted">Account</dt>
          <dd className="m-0 font-medium">
            <span className={accountToneClass(entry.account)}>
              {formatAccountStateLabel(entry.account, false)}
            </span>
          </dd>
        </div>

        <div className="flex items-center justify-between gap-2 @sm:flex-col @sm:items-start @sm:gap-0.5">
          <dt className="text-fg-muted">Adapter ({sourceLabel})</dt>
          <dd className="m-0 min-w-0 font-medium">
            <span className={availabilityToneClass(entry.adapter)}>
              {formatAvailabilityLabel(entry.adapter)}
            </span>
            <span className={cn("ml-1", accountToneClass(entry.adapterAccount))}>
              · {formatAccountStateLabel(entry.adapterAccount, true)}
            </span>
          </dd>
        </div>
      </dl>

      <div className="flex flex-col items-stretch gap-1.5 px-1 @sm:flex-row @sm:items-center @sm:justify-between">
        <p className="m-0 min-w-0 basis-full break-words text-fg-muted @sm:basis-0 @sm:flex-1">
          {assessment.summary}
        </p>
        <div className="ml-auto flex shrink-0 flex-wrap items-center justify-end gap-1">
          {showRecheck ? (
            <Button
              variant="ghost"
              size="xs"
              data-agent-picker-entry-recheck={key}
              onClick={onRecheck}
              className="focus-visible:ring-inset focus-visible:ring-offset-0"
            >
              <RefreshCw aria-hidden />
              Recheck
            </Button>
          ) : null}
          {canGuideLogin ? (
            <Button
              variant="outline"
              size="xs"
              data-agent-picker-sign-in={key}
              onClick={() => onStartLogin(entry)}
              className="focus-visible:ring-inset focus-visible:ring-offset-0"
            >
              <LogIn aria-hidden />
              Sign in…
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
