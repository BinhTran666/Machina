import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const DESKTOP_ROOT = path.resolve("apps/desktop");

async function loadLayoutModel() {
  const desktopRequire = createRequire(path.join(DESKTOP_ROOT, "package.json"));
  const { createServer } = await import(pathToFileURL(desktopRequire.resolve("vite")).href);
  const server = await createServer({
    configFile: path.join(DESKTOP_ROOT, "vite.fixtures.config.ts"),
    logLevel: "error",
    server: { middlewareMode: true },
    appType: "custom",
  });
  try {
    return await server.ssrLoadModule("/src/workbench/layout-model.ts");
  } finally {
    await server.close();
  }
}

test("resolveViewportTier classifies wide, medium, and narrow breakpoints", async () => {
  const mod = await loadLayoutModel();

  assert.equal(mod.resolveViewportTier(320), "narrow");
  assert.equal(mod.resolveViewportTier(390), "narrow");
  assert.equal(mod.resolveViewportTier(639), "narrow");
  assert.equal(mod.resolveViewportTier(640), "medium");
  assert.equal(mod.resolveViewportTier(720), "medium");
  assert.equal(mod.resolveViewportTier(959), "medium");
  assert.equal(mod.resolveViewportTier(960), "wide");
  assert.equal(mod.resolveViewportTier(1200), "wide");
});

test("createInitialLayoutState initializes expected default widths and flags", async () => {
  const mod = await loadLayoutModel();
  const state = mod.createInitialLayoutState();

  assert.deepEqual(state, {
    navigatorWidth: mod.NAVIGATOR_DEFAULT,
    inspectorWidth: mod.INSPECTOR_DEFAULT,
    navigatorCollapsed: false,
    inspectorCollapsed: false,
    narrowNavigatorOpen: false,
    overlayInspectorOpen: false,
  });
});

test("clampNavigatorWidth and clampInspectorWidth honor bounds and CENTER_MIN_WIDTH", async () => {
  const mod = await loadLayoutModel();

  assert.equal(mod.clampNavigatorWidth(50), mod.NAVIGATOR_MIN);
  assert.equal(mod.clampNavigatorWidth(600), mod.NAVIGATOR_MAX);
  assert.equal(mod.clampNavigatorWidth(300), 300);
  // 960 container - 280 inspector - 300 center = 380 max navigator width.
  assert.equal(mod.clampNavigatorWidth(400, 960, 280), 380);
  // Very tight container still respects NAVIGATOR_MIN.
  assert.equal(mod.clampNavigatorWidth(300, 500, 280), mod.NAVIGATOR_MIN);
  // Non-finite input falls back to default before clamping.
  assert.equal(mod.clampNavigatorWidth(Number.NaN), mod.NAVIGATOR_DEFAULT);

  assert.equal(mod.clampInspectorWidth(100), mod.INSPECTOR_MIN);
  assert.equal(mod.clampInspectorWidth(700), mod.INSPECTOR_MAX);
  assert.equal(mod.clampInspectorWidth(310), 310);
  // 960 container - 272 navigator - 300 center = 388 max inspector width.
  assert.equal(mod.clampInspectorWidth(420, 960, 272), 388);
  // Very tight container still respects INSPECTOR_MIN.
  assert.equal(mod.clampInspectorWidth(350, 500, 272), mod.INSPECTOR_MIN);
  assert.equal(mod.clampInspectorWidth(Number.POSITIVE_INFINITY), mod.INSPECTOR_DEFAULT);
});

test("resizeNavigatorBy and resizeInspectorBy apply signed deltas and respect docked opposing panes", async () => {
  const mod = await loadLayoutModel();
  const initial = mod.createInitialLayoutState();

  const widenedNav = mod.resizeNavigatorBy(initial, 120, 960);
  // 960 - 280 inspector - 300 center = 380 cap.
  assert.equal(widenedNav.navigatorWidth, 380);
  assert.equal(mod.resizeNavigatorBy(widenedNav, 48, 960), widenedNav);

  // Collapsing inspector frees room for navigator to reach NAVIGATOR_MAX.
  const inspectorCollapsed = { ...widenedNav, inspectorCollapsed: true };
  assert.equal(
    mod.resizeNavigatorBy(inspectorCollapsed, 48, 960).navigatorWidth,
    mod.NAVIGATOR_MAX,
  );

  // Below wide breakpoint, inspector is not docked so it does not cap navigator width.
  assert.equal(mod.resizeNavigatorBy(initial, 200, 720).navigatorWidth, mod.NAVIGATOR_MAX);

  // Inspector widens with positive delta and narrows with negative delta.
  const widenedInspector = mod.resizeInspectorBy(initial, 200, 960);
  // 960 - 272 navigator - 300 center = 388 cap.
  assert.equal(widenedInspector.inspectorWidth, 388);
  const narrowedInspector = mod.resizeInspectorBy(widenedInspector, -48, 960);
  assert.equal(narrowedInspector.inspectorWidth, 340);

  // Collapsing navigator frees room for inspector to reach INSPECTOR_MAX.
  const navigatorCollapsed = { ...widenedInspector, navigatorCollapsed: true };
  assert.equal(
    mod.resizeInspectorBy(navigatorCollapsed, 80, 960).inspectorWidth,
    mod.INSPECTOR_MAX,
  );
});

test("toggleNavigatorPane and toggleInspectorPane preserve widths and isolate narrow overlays", async () => {
  const mod = await loadLayoutModel();
  const custom = {
    ...mod.createInitialLayoutState(),
    navigatorWidth: 336,
    inspectorWidth: 348,
  };

  // Wide: toggles collapsed flags while preserving saved widths.
  const navCollapsedWide = mod.toggleNavigatorPane(custom, "wide");
  assert.equal(navCollapsedWide.navigatorCollapsed, true);
  assert.equal(navCollapsedWide.navigatorWidth, 336);
  const navRestoredWide = mod.toggleNavigatorPane(navCollapsedWide, "wide");
  assert.equal(navRestoredWide.navigatorCollapsed, false);
  assert.equal(navRestoredWide.navigatorWidth, 336);

  const inspCollapsedWide = mod.toggleInspectorPane(custom, "wide");
  assert.equal(inspCollapsedWide.inspectorCollapsed, true);
  assert.equal(inspCollapsedWide.inspectorWidth, 348);
  const inspRestoredWide = mod.toggleInspectorPane(inspCollapsedWide, "wide");
  assert.equal(inspRestoredWide.inspectorCollapsed, false);
  assert.equal(inspRestoredWide.inspectorWidth, 348);

  // Medium: navigator collapses docked; inspector toggles overlay without altering collapsed width.
  const navCollapsedMedium = mod.toggleNavigatorPane(custom, "medium");
  assert.equal(navCollapsedMedium.navigatorCollapsed, true);
  assert.equal(navCollapsedMedium.narrowNavigatorOpen, false);
  const inspOverlayMedium = mod.toggleInspectorPane(navCollapsedMedium, "medium");
  assert.equal(inspOverlayMedium.overlayInspectorOpen, true);
  assert.equal(inspOverlayMedium.inspectorCollapsed, false);
  assert.equal(inspOverlayMedium.inspectorWidth, 348);

  // Narrow: opening one overlay closes the other.
  const narrowNavOpen = mod.toggleNavigatorPane(custom, "narrow");
  assert.equal(narrowNavOpen.narrowNavigatorOpen, true);
  assert.equal(narrowNavOpen.overlayInspectorOpen, false);

  const narrowInspOpen = mod.toggleInspectorPane(narrowNavOpen, "narrow");
  assert.equal(narrowInspOpen.overlayInspectorOpen, true);
  assert.equal(narrowInspOpen.narrowNavigatorOpen, false);

  const narrowNavAgain = mod.toggleNavigatorPane(narrowInspOpen, "narrow");
  assert.equal(narrowNavAgain.narrowNavigatorOpen, true);
  assert.equal(narrowNavAgain.overlayInspectorOpen, false);
});

test("closeTransientOverlays clears overlay flags without touching docked state", async () => {
  const mod = await loadLayoutModel();
  const base = {
    navigatorWidth: 320,
    inspectorWidth: 360,
    navigatorCollapsed: true,
    inspectorCollapsed: true,
    narrowNavigatorOpen: false,
    overlayInspectorOpen: false,
  };
  assert.equal(mod.closeTransientOverlays(base), base);

  const withOverlays = {
    ...base,
    narrowNavigatorOpen: true,
    overlayInspectorOpen: true,
  };
  assert.deepEqual(mod.closeTransientOverlays(withOverlays), base);
});

test("resolveEffectivePaneWidths maintains CENTER_MIN_WIDTH across shrink, restore, and tier changes", async () => {
  const mod = await loadLayoutModel();
  const initial = mod.createInitialLayoutState();

  // Maximize both side panes at 1166 CSS px, then shrink to 970 CSS px.
  const navMax = mod.resizeNavigatorBy(initial, 400, 1166);
  const bothMax = mod.resizeInspectorBy(navMax, 400, 1166);
  assert.equal(bothMax.navigatorWidth, mod.NAVIGATOR_MAX);
  assert.equal(bothMax.inspectorWidth, mod.INSPECTOR_MAX);

  for (const chromeWidth of [42, 2]) {
    const shrunk = mod.resolveEffectivePaneWidths(bothMax, 970, chromeWidth);
    assert.ok(
      shrunk.centerWidth >= mod.CENTER_MIN_WIDTH,
      `chromeWidth=${chromeWidth}: expected centerWidth >= ${mod.CENTER_MIN_WIDTH}, got ${shrunk.centerWidth}`,
    );
    assert.ok(
      shrunk.navigatorWidth >= mod.NAVIGATOR_MIN,
      `chromeWidth=${chromeWidth}: expected navigatorWidth >= ${mod.NAVIGATOR_MIN}, got ${shrunk.navigatorWidth}`,
    );
    assert.ok(
      shrunk.inspectorWidth >= mod.INSPECTOR_MIN,
      `chromeWidth=${chromeWidth}: expected inspectorWidth >= ${mod.INSPECTOR_MIN}, got ${shrunk.inspectorWidth}`,
    );
    assert.ok(
      shrunk.navigatorWidth + shrunk.inspectorWidth + shrunk.centerWidth + chromeWidth <= 970,
      `chromeWidth=${chromeWidth}: panes overflowed 970px container`,
    );
  }

  // Collapse inspector at 970, maximize navigator to 400, then restore inspector (saved 360).
  const collapsed = mod.toggleInspectorPane({ ...initial, inspectorWidth: 360 }, "wide");
  const maxNavAlone = mod.resizeNavigatorBy(collapsed, 400, 970);
  assert.equal(maxNavAlone.navigatorWidth, mod.NAVIGATOR_MAX);
  const restored = mod.toggleInspectorPane(maxNavAlone, "wide");
  const effectiveAfterRestore = mod.resolveEffectivePaneWidths(restored, 970, 42);
  assert.ok(effectiveAfterRestore.centerWidth >= mod.CENTER_MIN_WIDTH);
  assert.ok(
    effectiveAfterRestore.navigatorWidth +
      effectiveAfterRestore.inspectorWidth +
      effectiveAfterRestore.centerWidth +
      42 <=
      970,
  );

  // Transition wide (1166) -> medium (720) -> narrow (390) -> wide (970).
  for (const width of [1166, 720, 970]) {
    const eff = mod.resolveEffectivePaneWidths(bothMax, width, 42);
    assert.ok(
      eff.centerWidth >= mod.CENTER_MIN_WIDTH,
      `width=${width}: expected centerWidth >= ${mod.CENTER_MIN_WIDTH}, got ${eff.centerWidth}`,
    );
  }
  const narrow = mod.resolveEffectivePaneWidths(bothMax, 390, 0);
  assert.equal(narrow.navigatorWidth, 0);
  assert.equal(narrow.inspectorWidth, 0);
  assert.equal(narrow.centerWidth, 390);
});

test("resizing compressed panes normalizes the opposing effective width without backward jumps", async () => {
  const mod = await loadLayoutModel();
  const initial = mod.createInitialLayoutState();
  const navMax = mod.resizeNavigatorBy(initial, 400, 1166);
  const bothMax = mod.resizeInspectorBy(navMax, 400, 1166);

  const compressed = mod.resolveEffectivePaneWidths(bothMax, 970, 42);
  assert.equal(compressed.navigatorWidth, 306);
  assert.equal(compressed.inspectorWidth, 321);

  const navWidened = mod.resizeNavigatorBy(bothMax, 16, 970, 42);
  assert.equal(navWidened.navigatorWidth, 307);
  assert.equal(navWidened.inspectorWidth, 321);
  assert.equal(
    mod.resolveEffectivePaneWidths(navWidened, 970, 42).navigatorWidth,
    navWidened.navigatorWidth,
  );
  assert.ok(
    mod.resolveEffectivePaneWidths(navWidened, 970, 42).centerWidth >= mod.CENTER_MIN_WIDTH,
  );

  const navNarrowed = mod.resizeNavigatorBy(bothMax, -16, 970, 42);
  assert.equal(navNarrowed.navigatorWidth, 290);
  assert.equal(navNarrowed.inspectorWidth, 321);
  assert.equal(
    mod.resolveEffectivePaneWidths(navNarrowed, 970, 42).navigatorWidth,
    navNarrowed.navigatorWidth,
  );

  const inspWidened = mod.resizeInspectorBy(bothMax, 16, 970, 42);
  assert.equal(inspWidened.navigatorWidth, 306);
  assert.equal(inspWidened.inspectorWidth, 322);
  assert.equal(
    mod.resolveEffectivePaneWidths(inspWidened, 970, 42).inspectorWidth,
    inspWidened.inspectorWidth,
  );
  assert.ok(
    mod.resolveEffectivePaneWidths(inspWidened, 970, 42).centerWidth >= mod.CENTER_MIN_WIDTH,
  );

  const inspNarrowed = mod.resizeInspectorBy(bothMax, -16, 970, 42);
  assert.equal(inspNarrowed.navigatorWidth, 306);
  assert.equal(inspNarrowed.inspectorWidth, 305);
  assert.equal(
    mod.resolveEffectivePaneWidths(inspNarrowed, 970, 42).inspectorWidth,
    inspNarrowed.inspectorWidth,
  );
});
