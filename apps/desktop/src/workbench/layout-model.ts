export const NAVIGATOR_MIN = 210;
export const NAVIGATOR_MAX = 400;
export const NAVIGATOR_DEFAULT = 272;

export const INSPECTOR_MIN = 220;
export const INSPECTOR_MAX = 420;
export const INSPECTOR_DEFAULT = 280;

export const CENTER_MIN_WIDTH = 300;
export const ACTIVITY_RAIL_WIDTH = 40;

export const RESIZE_STEP = 16;
export const RESIZE_LARGE_STEP = 48;

export const WIDE_BREAKPOINT = 960;
export const MEDIUM_BREAKPOINT = 640;

export type ViewportTier = "wide" | "medium" | "narrow";

export type WorkbenchLayoutState = {
  readonly navigatorWidth: number;
  readonly inspectorWidth: number;
  readonly navigatorCollapsed: boolean;
  readonly inspectorCollapsed: boolean;
  readonly narrowNavigatorOpen: boolean;
  readonly overlayInspectorOpen: boolean;
};

export type EffectivePaneWidths = {
  readonly navigatorWidth: number;
  readonly inspectorWidth: number;
  readonly centerWidth: number;
  readonly maxNavigatorWidth: number;
  readonly maxInspectorWidth: number;
};

export function createInitialLayoutState(): WorkbenchLayoutState {
  return {
    navigatorWidth: NAVIGATOR_DEFAULT,
    inspectorWidth: INSPECTOR_DEFAULT,
    navigatorCollapsed: false,
    inspectorCollapsed: false,
    narrowNavigatorOpen: false,
    overlayInspectorOpen: false,
  };
}

export function resolveViewportTier(containerWidth: number): ViewportTier {
  if (containerWidth >= WIDE_BREAKPOINT) return "wide";
  if (containerWidth >= MEDIUM_BREAKPOINT) return "medium";
  return "narrow";
}

function clampPaneWidth(
  width: number,
  min: number,
  max: number,
  fallback: number,
  containerWidth?: number,
  opposingOpenWidth = 0,
): number {
  const safeWidth = Number.isFinite(width) ? Math.round(width) : fallback;
  let effectiveMax = max;
  if (containerWidth !== undefined && Number.isFinite(containerWidth)) {
    const safeOpposing = Number.isFinite(opposingOpenWidth) ? Math.max(0, opposingOpenWidth) : 0;
    const availableMax = Math.max(
      min,
      Math.floor(containerWidth - safeOpposing - CENTER_MIN_WIDTH),
    );
    effectiveMax = Math.min(max, availableMax);
  }
  return Math.min(effectiveMax, Math.max(min, safeWidth));
}

export function clampNavigatorWidth(
  width: number,
  containerWidth?: number,
  inspectorOpenWidth = 0,
): number {
  return clampPaneWidth(
    width,
    NAVIGATOR_MIN,
    NAVIGATOR_MAX,
    NAVIGATOR_DEFAULT,
    containerWidth,
    inspectorOpenWidth,
  );
}

export function clampInspectorWidth(
  width: number,
  containerWidth?: number,
  navigatorOpenWidth = 0,
): number {
  return clampPaneWidth(
    width,
    INSPECTOR_MIN,
    INSPECTOR_MAX,
    INSPECTOR_DEFAULT,
    containerWidth,
    navigatorOpenWidth,
  );
}

function computeAvailable(containerWidth: number, chromeWidth: number): number {
  const safeContainer = Number.isFinite(containerWidth) ? containerWidth : WIDE_BREAKPOINT;
  const safeChrome = Number.isFinite(chromeWidth) ? Math.max(0, chromeWidth) : 0;
  return Math.max(0, Math.floor(safeContainer - safeChrome));
}

function clampDocked(
  width: number,
  min: number,
  max: number,
  fallback: number,
  budget: number,
): number {
  const cappedMax = Math.min(max, budget);
  const cappedMin = Math.min(min, cappedMax);
  return Math.min(cappedMax, Math.max(cappedMin, clampPaneWidth(width, min, max, fallback)));
}

/**
 * Resolves visible docked pane widths and handle maximums without mutating saved
 * widths, keeping at least `CENTER_MIN_WIDTH` for the center pane when possible.
 */
export function resolveEffectivePaneWidths(
  state: WorkbenchLayoutState,
  containerWidth: number,
  chromeWidth = 0,
): EffectivePaneWidths {
  const safeContainer = Number.isFinite(containerWidth) ? containerWidth : WIDE_BREAKPOINT;
  const available = computeAvailable(safeContainer, chromeWidth);
  const tier = resolveViewportTier(safeContainer);
  if (tier === "narrow") {
    return {
      navigatorWidth: 0,
      inspectorWidth: 0,
      centerWidth: available,
      maxNavigatorWidth: NAVIGATOR_MAX,
      maxInspectorWidth: INSPECTOR_MAX,
    };
  }

  const sideBudget = Math.max(0, available - CENTER_MIN_WIDTH);
  const maxNavAlone = Math.min(NAVIGATOR_MAX, sideBudget);
  const maxInspAlone = Math.min(INSPECTOR_MAX, sideBudget);
  const navDocked = !state.navigatorCollapsed;
  const inspDocked = tier === "wide" && !state.inspectorCollapsed;

  if (!navDocked && !inspDocked) {
    return {
      navigatorWidth: 0,
      inspectorWidth: 0,
      centerWidth: available,
      maxNavigatorWidth: maxNavAlone,
      maxInspectorWidth: tier === "medium" ? INSPECTOR_MAX : maxInspAlone,
    };
  }
  if (navDocked && !inspDocked) {
    const navigatorWidth = clampDocked(
      state.navigatorWidth,
      NAVIGATOR_MIN,
      NAVIGATOR_MAX,
      NAVIGATOR_DEFAULT,
      sideBudget,
    );
    return {
      navigatorWidth,
      inspectorWidth: 0,
      centerWidth: Math.max(0, available - navigatorWidth),
      maxNavigatorWidth: maxNavAlone,
      maxInspectorWidth: tier === "medium" ? INSPECTOR_MAX : maxInspAlone,
    };
  }
  if (!navDocked && inspDocked) {
    const inspectorWidth = clampDocked(
      state.inspectorWidth,
      INSPECTOR_MIN,
      INSPECTOR_MAX,
      INSPECTOR_DEFAULT,
      sideBudget,
    );
    return {
      navigatorWidth: 0,
      inspectorWidth,
      centerWidth: Math.max(0, available - inspectorWidth),
      maxNavigatorWidth: maxNavAlone,
      maxInspectorWidth: maxInspAlone,
    };
  }

  let nav = clampPaneWidth(state.navigatorWidth, NAVIGATOR_MIN, NAVIGATOR_MAX, NAVIGATOR_DEFAULT);
  let insp = clampPaneWidth(state.inspectorWidth, INSPECTOR_MIN, INSPECTOR_MAX, INSPECTOR_DEFAULT);
  if (nav + insp > sideBudget) {
    const minSum = NAVIGATOR_MIN + INSPECTOR_MIN;
    if (sideBudget >= minSum) {
      const navEx = nav - NAVIGATOR_MIN;
      const inspEx = insp - INSPECTOR_MIN;
      const excessBudget = sideBudget - minSum;
      nav = NAVIGATOR_MIN + Math.floor((navEx * excessBudget) / (navEx + inspEx));
      insp = INSPECTOR_MIN + Math.floor((inspEx * excessBudget) / (navEx + inspEx));
    } else {
      const total = nav + insp;
      nav = Math.floor((nav * sideBudget) / total);
      insp = Math.floor((insp * sideBudget) / total);
    }
    while (nav + insp > sideBudget) {
      if (nav >= insp && nav > 0) nav -= 1;
      else if (insp > 0) insp -= 1;
      else break;
    }
  }
  return {
    navigatorWidth: nav,
    inspectorWidth: insp,
    centerWidth: Math.max(0, available - nav - insp),
    maxNavigatorWidth: Math.min(maxNavAlone, Math.max(NAVIGATOR_MIN, sideBudget - insp)),
    maxInspectorWidth: Math.min(maxInspAlone, Math.max(INSPECTOR_MIN, sideBudget - nav)),
  };
}

export function resizeNavigatorBy(
  state: WorkbenchLayoutState,
  deltaPx: number,
  containerWidth: number,
  chromeWidth = 0,
): WorkbenchLayoutState {
  const safeContainer = Number.isFinite(containerWidth) ? containerWidth : WIDE_BREAKPOINT;
  const tier = resolveViewportTier(safeContainer);
  const available = computeAvailable(safeContainer, chromeWidth);
  const effective = resolveEffectivePaneWidths(state, safeContainer, chromeWidth);
  const inspDocked = tier === "wide" && !state.inspectorCollapsed;
  const base =
    tier !== "narrow" && !state.navigatorCollapsed
      ? effective.navigatorWidth
      : state.navigatorWidth;
  const opposing = inspDocked ? effective.inspectorWidth : 0;
  const navigatorWidth = clampNavigatorWidth(base + deltaPx, available, opposing);
  const inspectorWidth = inspDocked ? effective.inspectorWidth : state.inspectorWidth;
  return navigatorWidth === state.navigatorWidth && inspectorWidth === state.inspectorWidth
    ? state
    : { ...state, navigatorWidth, inspectorWidth };
}

export function resizeInspectorBy(
  state: WorkbenchLayoutState,
  deltaPx: number,
  containerWidth: number,
  chromeWidth = 0,
): WorkbenchLayoutState {
  const safeContainer = Number.isFinite(containerWidth) ? containerWidth : WIDE_BREAKPOINT;
  const tier = resolveViewportTier(safeContainer);
  const available = computeAvailable(safeContainer, chromeWidth);
  const effective = resolveEffectivePaneWidths(state, safeContainer, chromeWidth);
  const navDocked = tier !== "narrow" && !state.navigatorCollapsed;
  const base =
    tier === "wide" && !state.inspectorCollapsed ? effective.inspectorWidth : state.inspectorWidth;
  const opposing = navDocked ? effective.navigatorWidth : 0;
  const inspectorWidth = clampInspectorWidth(base + deltaPx, available, opposing);
  const navigatorWidth = navDocked ? effective.navigatorWidth : state.navigatorWidth;
  return inspectorWidth === state.inspectorWidth && navigatorWidth === state.navigatorWidth
    ? state
    : { ...state, navigatorWidth, inspectorWidth };
}

export function toggleNavigatorPane(
  state: WorkbenchLayoutState,
  tier: ViewportTier,
): WorkbenchLayoutState {
  if (tier === "narrow") {
    const narrowNavigatorOpen = !state.narrowNavigatorOpen;
    return {
      ...state,
      narrowNavigatorOpen,
      overlayInspectorOpen: narrowNavigatorOpen ? false : state.overlayInspectorOpen,
    };
  }
  return { ...state, navigatorCollapsed: !state.navigatorCollapsed };
}

export function toggleInspectorPane(
  state: WorkbenchLayoutState,
  tier: ViewportTier,
): WorkbenchLayoutState {
  if (tier === "wide") return { ...state, inspectorCollapsed: !state.inspectorCollapsed };
  const overlayInspectorOpen = !state.overlayInspectorOpen;
  return {
    ...state,
    overlayInspectorOpen,
    narrowNavigatorOpen:
      tier === "narrow" && overlayInspectorOpen ? false : state.narrowNavigatorOpen,
  };
}

export function closeTransientOverlays(state: WorkbenchLayoutState): WorkbenchLayoutState {
  if (!state.narrowNavigatorOpen && !state.overlayInspectorOpen) return state;
  return { ...state, narrowNavigatorOpen: false, overlayInspectorOpen: false };
}
