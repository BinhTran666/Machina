import { useState } from "react";
import { defineFixture } from "../component-fixtures/define-fixture";
import { NAVIGATOR_DEFAULT, NAVIGATOR_MAX, NAVIGATOR_MIN } from "./layout-model";
import { PaneResizeHandle } from "./PaneResizeHandle";

function HandleStage({
  edge = "left",
  showRight = false,
  initialWidth = NAVIGATOR_DEFAULT,
}: {
  readonly edge?: "left" | "right";
  readonly showRight?: boolean;
  readonly initialWidth?: number;
}) {
  const [width, setWidth] = useState(initialWidth);
  const clamp = (next: number) => Math.min(NAVIGATOR_MAX, Math.max(NAVIGATOR_MIN, next));

  return (
    <div className="flex h-40 w-full overflow-hidden rounded-lg border border-line-subtle bg-sidebar-worktree text-fg">
      <div className="flex w-44 shrink-0 items-center justify-center px-3 text-xs text-fg-muted">
        {edge === "left" ? `Navigator (${width}px)` : "Center pane"}
      </div>
      <PaneResizeHandle
        label={edge === "left" ? "Resize navigator pane" : "Resize inspector pane"}
        edge={edge}
        value={width}
        min={NAVIGATOR_MIN}
        max={NAVIGATOR_MAX}
        defaultValue={NAVIGATOR_DEFAULT}
        onResizeTo={(next) => setWidth(clamp(next))}
        onResizeBy={(delta) => setWidth((prev) => clamp(prev + delta))}
        onReset={() => setWidth(NAVIGATOR_DEFAULT)}
      />
      <div className="flex min-w-0 flex-1 items-center justify-center bg-canvas px-3 text-xs text-fg-muted">
        {showRight ? `Inspector (${width}px)` : "Center pane"}
      </div>
    </div>
  );
}

export const Default = defineFixture({
  width: 520,
  render: () => <HandleStage edge="left" />,
});

export const RightEdgeDivider = defineFixture({
  width: 520,
  render: () => <HandleStage edge="right" showRight />,
});

export const KeyboardFocused = defineFixture({
  width: 520,
  render: () => <HandleStage edge="left" />,
  interact: (frame) => {
    frame.querySelector<HTMLElement>('[data-slot="pane-resize-handle"]')?.focus();
  },
});

export const Dragging = defineFixture({
  width: 520,
  render: () => <HandleStage edge="right" showRight />,
  interact: (frame) => {
    const handle = frame.querySelector<HTMLElement>('[data-slot="pane-resize-handle"]');
    if (!handle) return;
    handle.focus();
    handle.setAttribute("data-dragging", "true");
    const line = handle.querySelector<HTMLElement>("span");
    if (line) {
      line.classList.remove("w-px", "bg-line-divider");
      line.classList.add("w-0.5", "bg-focus-ring");
    }
  },
});
