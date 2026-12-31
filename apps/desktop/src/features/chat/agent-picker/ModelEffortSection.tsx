import { useId } from "react";
import type { CatalogEntry, ModelId, ModelSelection } from "../../../bindings/bindings";
import { Button, FieldError } from "../../../design-system/primitives";
import type { PickerResolutionNotice } from "./catalog-types";

export type ModelEffortSectionProps = {
  readonly entry: CatalogEntry;
  readonly model: ModelSelection | null;
  readonly resolutionNotice: PickerResolutionNotice | null;
  readonly onSelectModel: (modelId: ModelId) => void;
  readonly onSelectEffort: (effort: string | null) => void;
};

/** Model and reasoning-effort selectors without silent fallback substitutions. */
export function ModelEffortSection({
  entry,
  model,
  resolutionNotice,
  onSelectModel,
  onSelectEffort,
}: ModelEffortSectionProps) {
  const selectId = useId();
  const errorId = useId();
  const modelError =
    resolutionNotice?.reason === "model_unavailable" ||
    resolutionNotice?.reason === "effort_unavailable"
      ? resolutionNotice.message
      : undefined;

  if (!entry.capabilities.modelSelection) {
    return (
      <div
        data-agent-picker-models="unsupported"
        className="rounded-md border border-line-subtle bg-canvas px-2.5 py-2 text-xs text-fg-muted"
      >
        Model selection is managed by this provider.
      </div>
    );
  }

  if (entry.models.length === 0) {
    return (
      <div
        data-agent-picker-models="empty"
        className="rounded-md border border-line-subtle bg-canvas px-2.5 py-2 text-xs text-warning"
      >
        No models available for this profile. Refresh after checking provider access.
      </div>
    );
  }

  const activeOption = model
    ? (entry.models.find((item) => item.modelId === model.modelId) ?? null)
    : null;
  const effortsSupported =
    entry.capabilities.effort && activeOption !== null && activeOption.efforts.length > 0;

  return (
    <div
      data-agent-picker-models="available"
      className="flex flex-col gap-2 border-t border-line-subtle pt-2.5"
    >
      <div className="flex flex-col gap-1">
        <label htmlFor={selectId} className="text-xs font-medium text-fg-muted">
          Model
        </label>
        <select
          id={selectId}
          data-agent-picker-model-select
          value={activeOption?.modelId ?? ""}
          aria-invalid={resolutionNotice?.reason === "model_unavailable" ? true : undefined}
          aria-describedby={modelError ? errorId : undefined}
          onChange={(event) => {
            const matched = entry.models.find((item) => item.modelId === event.target.value);
            if (matched) onSelectModel(matched.modelId);
          }}
          className="h-8 w-full min-w-0 rounded-sm border border-line bg-canvas px-2 text-xs text-fg outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
        >
          {!activeOption ? (
            <option value="" disabled>
              Select a model…
            </option>
          ) : null}
          {entry.models.map((item) => (
            <option key={item.modelId} value={item.modelId} className="bg-elevated text-fg">
              {item.modelId}
            </option>
          ))}
        </select>
      </div>

      <div className="flex flex-col gap-1">
        <span className="text-xs font-medium text-fg-muted">Effort</span>
        {effortsSupported && activeOption ? (
          <div
            role="radiogroup"
            aria-label="Reasoning effort"
            className="flex flex-wrap items-center gap-1"
          >
            <Button
              variant={model?.effort === null ? "secondary" : "ghost"}
              size="xs"
              role="radio"
              aria-checked={model?.effort === null}
              data-agent-picker-effort="default"
              onClick={() => onSelectEffort(null)}
            >
              Default
            </Button>
            {activeOption.efforts.map((effort) => {
              const checked = model?.effort === effort;
              return (
                <Button
                  key={effort}
                  variant={checked ? "secondary" : "ghost"}
                  size="xs"
                  role="radio"
                  aria-checked={checked}
                  data-agent-picker-effort={effort}
                  onClick={() => onSelectEffort(effort)}
                >
                  {effort}
                </Button>
              );
            })}
          </div>
        ) : (
          <p className="m-0 text-xs text-fg-muted">Effort selection unsupported for this model.</p>
        )}
      </div>

      <FieldError id={errorId} message={modelError} />
    </div>
  );
}
