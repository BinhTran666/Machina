import { Folder, GitBranch } from "lucide-react";
import type { ReactNode } from "react";

export type ComposerFooterBarProps = {
  readonly projectName?: string | undefined;
  readonly branchName?: string | undefined;
  readonly hostLabel?: string | undefined;
  readonly providerLabel?: string | undefined;
  readonly connectionLabel?: string | undefined;
  readonly shortcutHint?: string | undefined;
  readonly simulationDisclosure?: string | undefined;
  readonly footerSlot?: ReactNode | undefined;
};

/** Quiet context bar beneath the floating composer showing host, project, branch, and status metadata. */
export function ComposerFooterBar({
  projectName,
  branchName,
  hostLabel,
  providerLabel,
  connectionLabel,
  shortcutHint,
  simulationDisclosure,
  footerSlot,
}: ComposerFooterBarProps) {
  if (
    !projectName &&
    !branchName &&
    !hostLabel &&
    !providerLabel &&
    !connectionLabel &&
    !shortcutHint &&
    !simulationDisclosure &&
    !footerSlot
  ) {
    return null;
  }

  return (
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 px-1 text-xs text-fg-muted">
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5">
        {hostLabel && (
          <span
            data-chat-host-label
            className="shrink-0 rounded-xs border border-line-subtle bg-elevated px-1.5 py-0.5 text-xs font-medium text-fg"
          >
            {hostLabel}
          </span>
        )}
        {providerLabel && (
          <span data-chat-provider-label className="min-w-0 truncate">
            {providerLabel}
          </span>
        )}
        {connectionLabel && (
          <span data-chat-connection-label className="min-w-0 truncate">
            {connectionLabel}
          </span>
        )}
        {projectName && (
          <span className="inline-flex min-w-0 max-w-full items-center gap-1.5">
            <Folder aria-hidden className="size-3.5 shrink-0" />
            <span className="truncate">{projectName}</span>
          </span>
        )}
        {branchName && (
          <span className="inline-flex min-w-0 max-w-full items-center gap-1.5">
            <GitBranch aria-hidden className="size-3.5 shrink-0" />
            <span className="truncate">{branchName}</span>
          </span>
        )}
        {footerSlot}
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5">
        {shortcutHint && <span className="min-w-0 truncate text-fg-muted">{shortcutHint}</span>}
        {simulationDisclosure && (
          <span data-chat-simulation-disclosure className="min-w-0 break-words text-fg-muted">
            {simulationDisclosure}
          </span>
        )}
      </div>
    </div>
  );
}
