import { expect, test } from "../../support/fixture-page";

test.describe("PR #7 CodeRabbit regression suite", () => {
  test("WorkspaceRightPanel connects active tab and tabpanel via aria-controls and aria-labelledby", async ({
    openFixture,
  }) => {
    const { page, assertNoErrors } = await openFixture(
      "features/worktrees/WorkspaceInspector:RightPanelSwitcher",
    );
    const checkPair = async (tabName: string): Promise<void> => {
      const tab = page.getByRole("tab", { name: tabName });
      const panel = page.getByRole("tabpanel");
      const ids = await page.evaluate(
        ({ name }) => {
          const tabs = Array.from(document.querySelectorAll('[role="tab"]'));
          const activeTab = tabs.find((el) => el.getAttribute("aria-label") === name);
          const activePanel = document.querySelector('[role="tabpanel"]');
          return {
            tabId: activeTab?.id ?? "",
            tabControls: activeTab?.getAttribute("aria-controls") ?? "",
            panelId: activePanel?.id ?? "",
            panelLabelledBy: activePanel?.getAttribute("aria-labelledby") ?? "",
            selected: activeTab?.getAttribute("aria-selected") ?? "",
          };
        },
        { name: tabName },
      );
      expect(ids.selected).toBe("true");
      expect(ids.tabId.length, "Expected non-empty tab id").toBeGreaterThan(0);
      expect(ids.panelId.length, "Expected non-empty tabpanel id").toBeGreaterThan(0);
      expect(ids.tabControls).toBe(ids.panelId);
      expect(ids.panelLabelledBy).toBe(ids.tabId);
      expect(await tab.count()).toBe(1);
      expect(await panel.count()).toBe(1);
    };

    await checkPair("Source control");
    await page.getByRole("tab", { name: "Workspace inspector" }).click();
    await checkPair("Workspace inspector");
    assertNoErrors();
  });

  test("collapsing active worktree agents excludes hidden rows from ArrowDown and tabIndex=0", async ({
    openFixture,
  }) => {
    const { page, assertNoErrors } = await openFixture(
      "features/worktrees/WorktreeNavigator:DesktopDefault",
    );
    await page.getByRole("button", { name: "2 agents" }).click();
    expect(await page.locator('[data-slot="session-row"][data-worktree-id="oak"]').count()).toBe(0);

    const tabbableRows = await page.evaluate(() =>
      Array.from(document.querySelectorAll('[data-slot="session-row"]'))
        .filter((el) => el.getAttribute("tabindex") === "0")
        .map(
          (el) => `${el.getAttribute("data-worktree-id")}/${el.getAttribute("data-session-id")}`,
        ),
    );
    expect(tabbableRows).toEqual(["pine/main"]);

    const filter = page.getByLabel("Filter worktrees and sessions");
    await filter.focus();
    await page.keyboard.press("ArrowDown");
    const focused = await page.evaluate(() => {
      const el = document.activeElement;
      return el?.getAttribute("data-slot") === "session-row"
        ? `${el.getAttribute("data-worktree-id")}/${el.getAttribute("data-session-id")}`
        : null;
    });
    expect(focused).toBe("pine/main");
    assertNoErrors();
  });

  test("active worktree expander is disabled while filtering and clearing search preserves expanded state", async ({
    openFixture,
  }) => {
    const { page, assertNoErrors } = await openFixture(
      "features/worktrees/WorktreeNavigator:DesktopDefault",
    );
    const filter = page.getByLabel("Filter worktrees and sessions");
    await filter.fill("oak");
    const expander = page.getByRole("button", { name: "2 agents" });
    expect(await expander.isDisabled()).toBe(true);
    await expander.click({ force: true });
    expect(await page.locator('[data-slot="session-row"][data-worktree-id="oak"]').count()).toBe(2);

    await filter.fill("");
    expect(await expander.isDisabled()).toBe(false);
    expect(await expander.getAttribute("aria-expanded")).toBe("true");
    expect(await page.locator('[data-slot="session-row"][data-worktree-id="oak"]').count()).toBe(2);
    assertNoErrors();
  });

  test("retry recovery completes across simulated loading instead of stranding host in reconnecting", async ({
    openFixture,
  }) => {
    const { page, assertNoErrors } = await openFixture("workbench/Workbench:Interactive");
    const frozenAt = new Date("2026-01-01T00:00:00.000Z");
    await page.clock.install({ time: frozenAt });
    await page.clock.pauseAt(frozenAt);
    await page
      .locator('[data-slot="session-row"][data-worktree-id="pine"][data-session-id="main"]')
      .click();
    await page.getByRole("button", { name: "Simulate pine loss" }).click();
    await page.locator('[data-slot="workbench-host-unavailable"]').waitFor();
    await page.getByRole("button", { name: "Retry connection" }).click();

    await page.clock.runFor(100);
    await page.getByRole("button", { name: "Simulate loading" }).click();
    await page.locator('[data-slot="workbench-loading-state"]').waitFor();

    await page.clock.runFor(250);
    await page.getByRole("button", { name: "Restore catalog" }).click();
    await page.locator('[data-slot="demo-session-stand-in"]').waitFor();
    expect(
      await page.locator('[data-slot="workspace-inspector"]').getAttribute("data-inspector-kind"),
    ).toBe("ready");
    assertNoErrors();
  });

  test("newer host loss invalidates stale pending retry completion for the same host", async ({
    openFixture,
  }) => {
    const { page, assertNoErrors } = await openFixture("workbench/Workbench:Interactive");
    const frozenAt = new Date("2026-01-01T00:00:00.000Z");
    await page.clock.install({ time: frozenAt });
    await page.clock.pauseAt(frozenAt);
    await page
      .locator('[data-slot="session-row"][data-worktree-id="pine"][data-session-id="main"]')
      .click();
    await page.getByRole("button", { name: "Simulate pine loss" }).click();
    await page.locator('[data-slot="workbench-host-unavailable"]').waitFor();
    await page.getByRole("button", { name: "Retry connection" }).click();

    await page.clock.runFor(100);
    await page.getByRole("button", { name: "Recover pine" }).click();
    await page.locator('[data-slot="demo-session-stand-in"]').waitFor();
    await page.getByRole("button", { name: "Simulate pine loss" }).click();
    await page.locator('[data-slot="workbench-host-unavailable"]').waitFor();

    await page.clock.runFor(350);
    expect(await page.locator('[data-slot="workbench-host-unavailable"]').count()).toBe(1);
    expect(await page.locator('[data-slot="demo-session-stand-in"]').count()).toBe(0);
    expect(
      await page.locator('[data-slot="workspace-inspector"]').getAttribute("data-inspector-kind"),
    ).toBe("host-unavailable");
    assertNoErrors();
  });

  test("filter shortcuts do not escape while the medium-width inspector overlay is open", async ({
    openFixture,
  }) => {
    const { page, assertNoErrors } = await openFixture("workbench/Workbench:Width720");
    await page.getByRole("button", { name: "Toggle inspector" }).click();
    const overlay = page.locator('[data-slot="workbench-inspector-overlay"]');
    await overlay.waitFor();

    await page.keyboard.press("Control+f");
    let insideOverlay = await page.evaluate(() => {
      const dlg = document.querySelector('[data-slot="workbench-inspector-overlay"]');
      return Boolean(dlg && dlg.contains(document.activeElement));
    });
    expect(await overlay.count()).toBe(1);
    expect(insideOverlay, "Control+f should not pull focus behind open inspector").toBe(true);

    await page.keyboard.press("/");
    insideOverlay = await page.evaluate(() => {
      const dlg = document.querySelector('[data-slot="workbench-inspector-overlay"]');
      return Boolean(dlg && dlg.contains(document.activeElement));
    });
    expect(insideOverlay, "'/' should not pull focus behind open inspector").toBe(true);
    assertNoErrors();
  });

  test("OverlayDrawer Tab trap excludes roving tabIndex=-1 session rows and wraps inside drawer", async ({
    openFixture,
  }) => {
    const { page, assertNoErrors } = await openFixture("workbench/Workbench:Width320");
    await page.getByRole("button", { name: "Toggle navigator" }).click();
    const overlay = page.locator('[data-slot="workbench-navigator-overlay"]');
    await overlay.waitFor();

    const filter = overlay.getByLabel("Filter worktrees and sessions");
    await filter.fill("pine");
    expect(await overlay.locator('[data-slot="session-row"]').count()).toBe(2);

    await page.keyboard.press("ArrowDown");
    const onPineMain = await page.evaluate(() => {
      const el = document.activeElement;
      return `${el?.getAttribute("data-worktree-id")}/${el?.getAttribute("data-session-id")}`;
    });
    expect(onPineMain).toBe("pine/main");

    await page.keyboard.press("Tab");
    const afterTab = await page.evaluate(() => {
      const dlg = document.querySelector('[data-slot="workbench-navigator-overlay"]');
      return {
        inside: Boolean(dlg && dlg.contains(document.activeElement)),
        label: document.activeElement?.getAttribute("aria-label") ?? null,
        role: document.activeElement?.getAttribute("role") ?? null,
        tabIndex:
          document.activeElement instanceof HTMLElement ? document.activeElement.tabIndex : null,
      };
    });
    expect(afterTab.inside, "Tab must remain trapped inside narrow overlay drawer").toBe(true);
    expect(afterTab.tabIndex, "Tab must not land on a roving tabIndex=-1 row").not.toBe(-1);
    assertNoErrors();
  });
});
