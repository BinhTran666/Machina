import { type Dispatch, type RefObject, type SetStateAction, useEffect } from "react";
import { isModKeyPressed } from "../design-system/platform-keys";
import {
  closeTransientOverlays,
  toggleInspectorPane,
  toggleNavigatorPane,
  type ViewportTier,
  type WorkbenchLayoutState,
} from "./layout-model";

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}

export function useWorkbenchShortcuts({
  rootRef,
  filterInputRef,
  pendingFilterFocusRef,
  tier,
  layout,
  setLayout,
}: {
  readonly rootRef: RefObject<HTMLDivElement | null>;
  readonly filterInputRef: RefObject<HTMLInputElement | null>;
  readonly pendingFilterFocusRef: RefObject<boolean>;
  readonly tier: ViewportTier;
  readonly layout: WorkbenchLayoutState;
  readonly setLayout: Dispatch<SetStateAction<WorkbenchLayoutState>>;
}) {
  const isNarrow = tier === "narrow";

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const rootEl = rootRef.current;
      if (!rootEl) return;
      const target = event.target;
      const insideWorkbench =
        target instanceof Node ? rootEl.contains(target) || target === document.body : false;
      if (!insideWorkbench) return;

      if (event.key === "Escape" && (layout.narrowNavigatorOpen || layout.overlayInspectorOpen)) {
        event.preventDefault();
        setLayout((prev) => closeTransientOverlays(prev));
        return;
      }

      if (isModKeyPressed(event) && event.key.toLowerCase() === "b") {
        event.preventDefault();
        setLayout((prev) => toggleNavigatorPane(prev, tier));
        return;
      }

      if (isModKeyPressed(event) && event.key.toLowerCase() === "i") {
        event.preventDefault();
        setLayout((prev) => toggleInspectorPane(prev, tier));
        return;
      }

      if (
        (isModKeyPressed(event) && event.key.toLowerCase() === "f") ||
        (event.key === "/" && !isEditableElement(target))
      ) {
        if (layout.overlayInspectorOpen) return;
        event.preventDefault();
        if (isNarrow && !layout.narrowNavigatorOpen) {
          pendingFilterFocusRef.current = true;
          setLayout((prev) => toggleNavigatorPane(prev, tier));
        } else if (!isNarrow && layout.navigatorCollapsed) {
          pendingFilterFocusRef.current = true;
          setLayout((prev) => toggleNavigatorPane(prev, tier));
        } else {
          filterInputRef.current?.focus();
        }
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [
    filterInputRef,
    isNarrow,
    layout.narrowNavigatorOpen,
    layout.navigatorCollapsed,
    layout.overlayInspectorOpen,
    pendingFilterFocusRef,
    rootRef,
    setLayout,
    tier,
  ]);
}
