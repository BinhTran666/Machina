import { Folder, GitBranch } from "lucide-react";

export type ComposerFooterBarProps = {
  readonly projectName?: string | undefined;
  readonly branchName?: string | undefined;
  readonly simulationDisclosure?: string | undefined;
};

/** Quiet context bar beneath the floating composer showing project, branch, and demo disclosure. */
export function ComposerFooterBar({
  projectName,
  branchName,
  simulationDisclosure,
}: ComposerFooterBarProps) {
  if (!projectName && !branchName && !simulationDisclosure) {
    return null;
  }

  return (
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 px-1 text-xs text-fg-muted">
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5">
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
      </div>
      {simulationDisclosure && (
        <span data-chat-simulation-disclosure className="min-w-0 break-words text-fg-muted">
          {simulationDisclosure}
        </span>
      )}
    </div>
  );
}
