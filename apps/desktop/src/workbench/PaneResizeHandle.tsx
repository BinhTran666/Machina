import {
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  useRef,
  useState,
} from "react";
import { cn } from "../design-system/cn";
import { RESIZE_LARGE_STEP, RESIZE_STEP } from "./layout-model";

export type PaneResizeHandleProps = {
  label: string;
  edge: "left" | "right";
  value: number;
  min: number;
  max: number;
  defaultValue: number;
  onResizeTo: (nextWidth: number) => void;
  onResizeBy: (deltaPx: number) => void;
  onReset: () => void;
  className?: string;
};

type DragSession = {
  readonly pointerId: number;
  readonly startX: number;
  readonly startValue: number;
};

export function PaneResizeHandle({
  label,
  edge,
  value,
  min,
  max,
  defaultValue,
  onResizeTo,
  onResizeBy,
  onReset,
  className,
}: PaneResizeHandleProps) {
  const dragRef = useRef<DragSession | null>(null);
  const [dragging, setDragging] = useState(false);

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = { pointerId: event.pointerId, startX: event.clientX, startValue: value };
    setDragging(true);
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const rawDelta = event.clientX - drag.startX;
    const signedDelta = edge === "left" ? rawDelta : -rawDelta;
    onResizeTo(drag.startValue + signedDelta);
  };

  const endDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    setDragging(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const handleLostPointerCapture = () => {
    if (dragRef.current === null) return;
    dragRef.current = null;
    setDragging(false);
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? RESIZE_LARGE_STEP : RESIZE_STEP;
    const direction = edge === "left" ? 1 : -1;
    switch (event.key) {
      case "ArrowRight":
        event.preventDefault();
        onResizeBy(step * direction);
        break;
      case "ArrowLeft":
        event.preventDefault();
        onResizeBy(-step * direction);
        break;
      case "Home":
        event.preventDefault();
        onResizeTo(min);
        break;
      case "End":
        event.preventDefault();
        onResizeTo(max);
        break;
      case "Enter":
        event.preventDefault();
        onResizeTo(defaultValue);
        break;
      default:
        break;
    }
  };

  return (
    <div
      role="separator"
      tabIndex={0}
      data-slot="pane-resize-handle"
      data-edge={edge}
      data-dragging={dragging ? "true" : undefined}
      aria-orientation="vertical"
      aria-label={label}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={Math.round(value)}
      title={`${label} (double-click to reset)`}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onLostPointerCapture={handleLostPointerCapture}
      onKeyDown={handleKeyDown}
      onDoubleClick={onReset}
      className={cn(
        "group relative z-10 -mx-1 flex w-2 shrink-0 touch-none cursor-col-resize items-center justify-center select-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-inset",
        className,
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          "h-full transition-colors group-hover:w-0.5 group-hover:bg-focus-ring group-focus-visible:w-0.5 group-focus-visible:bg-focus-ring",
          dragging
            ? "w-0.5 bg-focus-ring"
            : edge === "left"
              ? "w-px bg-transparent"
              : "w-px bg-line-divider",
        )}
      />
    </div>
  );
}
