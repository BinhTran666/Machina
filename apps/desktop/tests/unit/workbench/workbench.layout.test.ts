import { describe, expect, it } from "vitest";
import {
  CENTER_MIN_WIDTH,
  clampInspectorWidth,
  clampNavigatorWidth,
  closeTransientOverlays,
  createInitialLayoutState,
  INSPECTOR_DEFAULT,
  INSPECTOR_MAX,
  INSPECTOR_MIN,
  NAVIGATOR_DEFAULT,
  NAVIGATOR_MAX,
  NAVIGATOR_MIN,
  resizeInspectorBy,
  resizeNavigatorBy,
  resolveEffectivePaneWidths,
  resolveViewportTier,
  toggleInspectorPane,
  toggleNavigatorPane,
} from "../../../src/workbench/layout-model";

describe("workbench layout model", () => {
  it("resolveViewportTier classifies wide, medium, and narrow breakpoints", () => {
    expect(resolveViewportTier(320)).toBe("narrow");
    expect(resolveViewportTier(390)).toBe("narrow");
    expect(resolveViewportTier(639)).toBe("narrow");
    expect(resolveViewportTier(640)).toBe("medium");
    expect(resolveViewportTier(720)).toBe("medium");
    expect(resolveViewportTier(959)).toBe("medium");
    expect(resolveViewportTier(960)).toBe("wide");
    expect(resolveViewportTier(1200)).toBe("wide");
  });

  it("createInitialLayoutState initializes expected default widths and flags", () => {
    const state = createInitialLayoutState();

    expect(state).toEqual({
      navigatorWidth: NAVIGATOR_DEFAULT,
      inspectorWidth: INSPECTOR_DEFAULT,
      navigatorCollapsed: false,
      inspectorCollapsed: false,
      narrowNavigatorOpen: false,
      overlayInspectorOpen: false,
    });
  });

  it("clampNavigatorWidth and clampInspectorWidth honor bounds and CENTER_MIN_WIDTH", () => {
    expect(clampNavigatorWidth(50)).toBe(NAVIGATOR_MIN);
    expect(clampNavigatorWidth(600)).toBe(NAVIGATOR_MAX);
    expect(clampNavigatorWidth(300)).toBe(300);
    // 960 container - 280 inspector - 300 center = 380 max navigator width.
    expect(clampNavigatorWidth(400, 960, 280)).toBe(380);
    // Very tight container still respects NAVIGATOR_MIN.
    expect(clampNavigatorWidth(300, 500, 280)).toBe(NAVIGATOR_MIN);
    // Non-finite input falls back to default before clamping.
    expect(clampNavigatorWidth(Number.NaN)).toBe(NAVIGATOR_DEFAULT);

    expect(clampInspectorWidth(100)).toBe(INSPECTOR_MIN);
    expect(clampInspectorWidth(700)).toBe(INSPECTOR_MAX);
    expect(clampInspectorWidth(310)).toBe(310);
    // 960 container - 272 navigator - 300 center = 388 max inspector width.
    expect(clampInspectorWidth(420, 960, 272)).toBe(388);
    // Very tight container still respects INSPECTOR_MIN.
    expect(clampInspectorWidth(350, 500, 272)).toBe(INSPECTOR_MIN);
    expect(clampInspectorWidth(Number.POSITIVE_INFINITY)).toBe(INSPECTOR_DEFAULT);
  });

  it("resizeNavigatorBy and resizeInspectorBy apply signed deltas and respect docked opposing panes", () => {
    const initial = createInitialLayoutState();

    const widenedNav = resizeNavigatorBy(initial, 120, 960);
    // 960 - 280 inspector - 300 center = 380 cap.
    expect(widenedNav.navigatorWidth).toBe(380);
    expect(resizeNavigatorBy(widenedNav, 48, 960)).toBe(widenedNav);

    // Collapsing inspector frees room for navigator to reach NAVIGATOR_MAX.
    const inspectorCollapsed = { ...widenedNav, inspectorCollapsed: true };
    expect(resizeNavigatorBy(inspectorCollapsed, 48, 960).navigatorWidth).toBe(NAVIGATOR_MAX);

    // Below wide breakpoint, inspector is not docked so it does not cap navigator width.
    expect(resizeNavigatorBy(initial, 200, 720).navigatorWidth).toBe(NAVIGATOR_MAX);

    // Inspector widens with positive delta and narrows with negative delta.
    const widenedInspector = resizeInspectorBy(initial, 200, 960);
    // 960 - 272 navigator - 300 center = 388 cap.
    expect(widenedInspector.inspectorWidth).toBe(388);
    const narrowedInspector = resizeInspectorBy(widenedInspector, -48, 960);
    expect(narrowedInspector.inspectorWidth).toBe(340);

    // Collapsing navigator frees room for inspector to reach INSPECTOR_MAX.
    const navigatorCollapsed = { ...widenedInspector, navigatorCollapsed: true };
    expect(resizeInspectorBy(navigatorCollapsed, 80, 960).inspectorWidth).toBe(INSPECTOR_MAX);
  });

  it("toggleNavigatorPane and toggleInspectorPane preserve widths and isolate narrow overlays", () => {
    const custom = {
      ...createInitialLayoutState(),
      navigatorWidth: 336,
      inspectorWidth: 348,
    };

    // Wide: toggles collapsed flags while preserving saved widths.
    const navCollapsedWide = toggleNavigatorPane(custom, "wide");
    expect(navCollapsedWide.navigatorCollapsed).toBe(true);
    expect(navCollapsedWide.navigatorWidth).toBe(336);
    const navRestoredWide = toggleNavigatorPane(navCollapsedWide, "wide");
    expect(navRestoredWide.navigatorCollapsed).toBe(false);
    expect(navRestoredWide.navigatorWidth).toBe(336);

    const inspCollapsedWide = toggleInspectorPane(custom, "wide");
    expect(inspCollapsedWide.inspectorCollapsed).toBe(true);
    expect(inspCollapsedWide.inspectorWidth).toBe(348);
    const inspRestoredWide = toggleInspectorPane(inspCollapsedWide, "wide");
    expect(inspRestoredWide.inspectorCollapsed).toBe(false);
    expect(inspRestoredWide.inspectorWidth).toBe(348);

    // Medium: navigator collapses docked; inspector toggles overlay without altering collapsed width.
    const navCollapsedMedium = toggleNavigatorPane(custom, "medium");
    expect(navCollapsedMedium.navigatorCollapsed).toBe(true);
    expect(navCollapsedMedium.narrowNavigatorOpen).toBe(false);
    const inspOverlayMedium = toggleInspectorPane(navCollapsedMedium, "medium");
    expect(inspOverlayMedium.overlayInspectorOpen).toBe(true);
    expect(inspOverlayMedium.inspectorCollapsed).toBe(false);
    expect(inspOverlayMedium.inspectorWidth).toBe(348);

    // Narrow: opening one overlay closes the other.
    const narrowNavOpen = toggleNavigatorPane(custom, "narrow");
    expect(narrowNavOpen.narrowNavigatorOpen).toBe(true);
    expect(narrowNavOpen.overlayInspectorOpen).toBe(false);

    const narrowInspOpen = toggleInspectorPane(narrowNavOpen, "narrow");
    expect(narrowInspOpen.overlayInspectorOpen).toBe(true);
    expect(narrowInspOpen.narrowNavigatorOpen).toBe(false);

    const narrowNavAgain = toggleNavigatorPane(narrowInspOpen, "narrow");
    expect(narrowNavAgain.narrowNavigatorOpen).toBe(true);
    expect(narrowNavAgain.overlayInspectorOpen).toBe(false);
  });

  it("closeTransientOverlays clears overlay flags without touching docked state", () => {
    const base = {
      navigatorWidth: 320,
      inspectorWidth: 360,
      navigatorCollapsed: true,
      inspectorCollapsed: true,
      narrowNavigatorOpen: false,
      overlayInspectorOpen: false,
    };
    expect(closeTransientOverlays(base)).toBe(base);

    const withOverlays = {
      ...base,
      narrowNavigatorOpen: true,
      overlayInspectorOpen: true,
    };
    expect(closeTransientOverlays(withOverlays)).toEqual(base);
  });

  it("resolveEffectivePaneWidths maintains CENTER_MIN_WIDTH across shrink, restore, and tier changes", () => {
    const initial = createInitialLayoutState();

    // Maximize both side panes at 1166 CSS px, then shrink to 970 CSS px.
    const navMax = resizeNavigatorBy(initial, 400, 1166);
    const bothMax = resizeInspectorBy(navMax, 400, 1166);
    expect(bothMax.navigatorWidth).toBe(NAVIGATOR_MAX);
    expect(bothMax.inspectorWidth).toBe(INSPECTOR_MAX);

    for (const chromeWidth of [42, 2]) {
      const shrunk = resolveEffectivePaneWidths(bothMax, 970, chromeWidth);
      expect(
        shrunk.centerWidth,
        `chromeWidth=${chromeWidth}: expected centerWidth >= ${CENTER_MIN_WIDTH}, got ${shrunk.centerWidth}`,
      ).toBeGreaterThanOrEqual(CENTER_MIN_WIDTH);
      expect(
        shrunk.navigatorWidth,
        `chromeWidth=${chromeWidth}: expected navigatorWidth >= ${NAVIGATOR_MIN}, got ${shrunk.navigatorWidth}`,
      ).toBeGreaterThanOrEqual(NAVIGATOR_MIN);
      expect(
        shrunk.inspectorWidth,
        `chromeWidth=${chromeWidth}: expected inspectorWidth >= ${INSPECTOR_MIN}, got ${shrunk.inspectorWidth}`,
      ).toBeGreaterThanOrEqual(INSPECTOR_MIN);
      expect(
        shrunk.navigatorWidth + shrunk.inspectorWidth + shrunk.centerWidth + chromeWidth,
        `chromeWidth=${chromeWidth}: panes overflowed 970px container`,
      ).toBeLessThanOrEqual(970);
    }

    // Collapse inspector at 970, maximize navigator to 400, then restore inspector (saved 360).
    const collapsed = toggleInspectorPane({ ...initial, inspectorWidth: 360 }, "wide");
    const maxNavAlone = resizeNavigatorBy(collapsed, 400, 970);
    expect(maxNavAlone.navigatorWidth).toBe(NAVIGATOR_MAX);
    const restored = toggleInspectorPane(maxNavAlone, "wide");
    const effectiveAfterRestore = resolveEffectivePaneWidths(restored, 970, 42);
    expect(effectiveAfterRestore.centerWidth).toBeGreaterThanOrEqual(CENTER_MIN_WIDTH);
    expect(
      effectiveAfterRestore.navigatorWidth +
        effectiveAfterRestore.inspectorWidth +
        effectiveAfterRestore.centerWidth +
        42,
    ).toBeLessThanOrEqual(970);

    // Transition wide (1166) -> medium (720) -> narrow (390) -> wide (970).
    for (const width of [1166, 720, 970]) {
      const eff = resolveEffectivePaneWidths(bothMax, width, 42);
      expect(
        eff.centerWidth,
        `width=${width}: expected centerWidth >= ${CENTER_MIN_WIDTH}, got ${eff.centerWidth}`,
      ).toBeGreaterThanOrEqual(CENTER_MIN_WIDTH);
    }
    const narrow = resolveEffectivePaneWidths(bothMax, 390, 0);
    expect(narrow.navigatorWidth).toBe(0);
    expect(narrow.inspectorWidth).toBe(0);
    expect(narrow.centerWidth).toBe(390);
  });

  it("resizing compressed panes normalizes the opposing effective width without backward jumps", () => {
    const initial = createInitialLayoutState();
    const navMax = resizeNavigatorBy(initial, 400, 1166);
    const bothMax = resizeInspectorBy(navMax, 400, 1166);

    const compressed = resolveEffectivePaneWidths(bothMax, 970, 42);
    expect(compressed.navigatorWidth).toBe(306);
    expect(compressed.inspectorWidth).toBe(321);

    const navWidened = resizeNavigatorBy(bothMax, 16, 970, 42);
    expect(navWidened.navigatorWidth).toBe(307);
    expect(navWidened.inspectorWidth).toBe(321);
    expect(resolveEffectivePaneWidths(navWidened, 970, 42).navigatorWidth).toBe(
      navWidened.navigatorWidth,
    );
    expect(resolveEffectivePaneWidths(navWidened, 970, 42).centerWidth).toBeGreaterThanOrEqual(
      CENTER_MIN_WIDTH,
    );

    const navNarrowed = resizeNavigatorBy(bothMax, -16, 970, 42);
    expect(navNarrowed.navigatorWidth).toBe(290);
    expect(navNarrowed.inspectorWidth).toBe(321);
    expect(resolveEffectivePaneWidths(navNarrowed, 970, 42).navigatorWidth).toBe(
      navNarrowed.navigatorWidth,
    );

    const inspWidened = resizeInspectorBy(bothMax, 16, 970, 42);
    expect(inspWidened.navigatorWidth).toBe(306);
    expect(inspWidened.inspectorWidth).toBe(322);
    expect(resolveEffectivePaneWidths(inspWidened, 970, 42).inspectorWidth).toBe(
      inspWidened.inspectorWidth,
    );
    expect(resolveEffectivePaneWidths(inspWidened, 970, 42).centerWidth).toBeGreaterThanOrEqual(
      CENTER_MIN_WIDTH,
    );

    const inspNarrowed = resizeInspectorBy(bothMax, -16, 970, 42);
    expect(inspNarrowed.navigatorWidth).toBe(306);
    expect(inspNarrowed.inspectorWidth).toBe(305);
    expect(resolveEffectivePaneWidths(inspNarrowed, 970, 42).inspectorWidth).toBe(
      inspNarrowed.inspectorWidth,
    );
  });
});
