import { FileText, GitBranch, LayoutGrid, ListChecks, PanelRight, X } from "lucide-react";
import { type KeyboardEvent, useId } from "react";
import { cn } from "../../design-system/cn";
import { modKeyLabel } from "../../design-system/platform-keys";
import { Button } from "../../design-system/primitives";
import type { ResolvedSelection, RightPanelView } from "./model";
import { SourceControlPanel } from "./SourceControlPanel";
import { WorkspaceInspector } from "./WorkspaceInspector";

export type WorkspaceRightPanelProps = {
  resolved: ResolvedSelection;
  activeView: RightPanelView;
  onViewChange: (view: RightPanelView) => void;
  density?: "compact" | "comfortable";
  loadingDelayMs?: number;
  showLoadingSpinner?: boolean;
  onToggleCollapse?: () => void;
  inspectorExpanded?: boolean;
  onClose?: () => void;
  className?: string;
};

const PANEL_TABS = [
  { id: "files", label: "Files (preview unavailable)", Icon: FileText, view: null },
  { id: "inspector", label: "Workspace inspector", Icon: LayoutGrid, view: "inspector" },
  { id: "source-control", label: "Source control", Icon: GitBranch, view: "source-control" },
  { id: "checks", label: "Checks (preview unavailable)", Icon: ListChecks, view: null },
] as const;

export function WorkspaceRightPanel({
  resolved,
  activeView,
  onViewChange,
  density = "compact",
  loadingDelayMs = 200,
  showLoadingSpinner = true,
  onToggleCollapse,
  inspectorExpanded = true,
  onClose,
  className,
}: WorkspaceRightPanelProps) {
  const baseId = useId();
  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, current: RightPanelView) => {
    if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
    event.preventDefault();
    const nextView: RightPanelView = current === "inspector" ? "source-control" : "inspector";
    onViewChange(nextView);
    event.currentTarget
      .closest('[role="tablist"]')
      ?.querySelector<HTMLButtonElement>(`[data-panel-view="${nextView}"]`)
      ?.focus();
  };

  const shared = { resolved, loadingDelayMs, showLoadingSpinner };

  return (
    <div
      data-slot="workspace-right-panel"
      className={cn("flex min-h-0 flex-1 flex-col bg-sidebar-standard text-fg", className)}
    >
      <div className="flex h-9 shrink-0 items-center justify-between gap-1 border-b border-line-subtle bg-sidebar-standard px-2">
        <div
          role="tablist"
          aria-label="Right panel views"
          className="flex min-w-0 items-center gap-0.5"
        >
          {PANEL_TABS.map(({ id, label, Icon, view }) => {
            const isSelected = view !== null && activeView === view;
            return (
              <button
                key={id}
                id={view ? `${baseId}-tab-${view}` : undefined}
                type="button"
                role="tab"
                data-panel-view={view ?? undefined}
                aria-selected={isSelected}
                aria-controls={view ? `${baseId}-panel-${view}` : undefined}
                aria-label={label}
                title={label}
                disabled={view === null}
                tabIndex={isSelected ? 0 : -1}
                onClick={view ? () => onViewChange(view) : undefined}
                onKeyDown={view ? (event) => handleTabKeyDown(event, view) : undefined}
                className={cn(
                  "inline-flex size-7 shrink-0 items-center justify-center rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-inset",
                  view === null
                    ? "cursor-not-allowed text-fg-muted opacity-45"
                    : isSelected
                      ? "cursor-pointer bg-elevated text-fg"
                      : "cursor-pointer text-fg-muted hover:bg-elevated hover:text-fg",
                )}
              >
                <Icon className="size-3.5" aria-hidden="true" />
              </button>
            );
          })}
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          {onClose ? (
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label="Close inspector"
              title="Close inspector (Esc)"
              onClick={onClose}
            >
              <X />
            </Button>
          ) : onToggleCollapse ? (
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Toggle inspector"
              aria-expanded={inspectorExpanded}
              title={`Toggle right panel (${modKeyLabel()}+I)`}
              onClick={onToggleCollapse}
            >
              <PanelRight />
            </Button>
          ) : null}
        </div>
      </div>

      <div
        role="tabpanel"
        id={`${baseId}-panel-${activeView}`}
        aria-labelledby={`${baseId}-tab-${activeView}`}
        className="flex min-h-0 flex-1 flex-col overflow-hidden"
      >
        {activeView === "source-control" ? (
          <SourceControlPanel {...shared} />
        ) : (
          <WorkspaceInspector {...shared} density={density} hideHeader />
        )}
      </div>
    </div>
  );
}
