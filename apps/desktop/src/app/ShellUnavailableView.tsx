import { RotateCw, Unplug } from "lucide-react";
import { Button } from "../design-system/primitives";
import { Workbench } from "../workbench";
import { toWorktreeCatalogState } from "./workspace-catalog-projection";
import { createEmptyWorkspaceState } from "./workspace-state";

export type ShellUnavailableViewProps = {
  readonly kind: "checking" | "browser" | "error";
  readonly onOpenDiagnostics: () => void;
  readonly onRetry: () => void;
};

/** Honest fail-closed view when the native Tauri shell is unavailable; never substitutes a simulator. */
export function ShellUnavailableView({
  kind,
  onOpenDiagnostics,
  onRetry,
}: ShellUnavailableViewProps) {
  const unavailableState = createEmptyWorkspaceState(null);
  const catalog =
    kind === "checking"
      ? { kind: "loading" as const, label: "Connecting to native shell…" }
      : toWorktreeCatalogState(
          unavailableState,
          { sessions: {}, activeScopesByConversation: {}, draftsByConversation: {} },
          null,
        );

  return (
    <Workbench
      catalog={catalog}
      selection={null}
      onSelectSession={() => undefined}
      renderSession={() => null}
      filterQuery=""
      onFilterQueryChange={() => undefined}
      collapsedRepoIds={new Set()}
      onToggleRepo={() => undefined}
      demoLabel={null}
      headerMode="tabs"
      emptyState={
        <div
          data-slot="shell-disconnected-state"
          data-shell-state={kind}
          className="flex min-h-full flex-col items-center justify-center p-6 text-fg"
        >
          <div className="flex w-full max-w-md flex-col gap-3 rounded-lg border border-line-subtle bg-surface p-5 shadow-xs">
            <div className="flex items-center gap-2 text-warning">
              <Unplug aria-hidden className="size-4 shrink-0" />
              <h2 className="m-0 text-sm font-semibold text-fg">
                {kind === "browser"
                  ? "Native shell transport unavailable"
                  : "Could not connect to native shell"}
              </h2>
            </div>
            <p className="m-0 text-xs text-fg-muted">
              {kind === "browser"
                ? "Production chat requires the Tauri native shell. Run just dev to connect to local execution hosts."
                : "The native shell did not return host build information. No simulated runtime will be substituted."}
            </p>
            <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
              <Button variant="ghost" size="sm" onClick={onOpenDiagnostics}>
                Diagnostics
              </Button>
              <Button variant="default" size="sm" onClick={onRetry}>
                <RotateCw aria-hidden className="size-3.5" />
                Retry connection
              </Button>
            </div>
          </div>
        </div>
      }
      className="h-full rounded-none border-0"
    />
  );
}
