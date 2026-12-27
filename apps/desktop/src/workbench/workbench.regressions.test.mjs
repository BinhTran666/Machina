import assert from "node:assert/strict";
import test from "node:test";
import { withWorkbenchBrowser } from "./test-browser-session.mjs";

test("PR #7 CodeRabbit regression suite", async (t) => {
  await withWorkbenchBrowser(async ({ openFixture }) => {
    await t.test(
      "WorkspaceRightPanel connects active tab and tabpanel via aria-controls and aria-labelledby",
      async () => {
        const { page, context, errors } = await openFixture(
          "features/worktrees/WorkspaceInspector:RightPanelSwitcher",
        );
        try {
          const checkPair = async (tabName) => {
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
            assert.equal(ids.selected, "true");
            assert.ok(ids.tabId.length > 0, "Expected non-empty tab id");
            assert.ok(ids.panelId.length > 0, "Expected non-empty tabpanel id");
            assert.equal(ids.tabControls, ids.panelId);
            assert.equal(ids.panelLabelledBy, ids.tabId);
            assert.equal(await tab.count(), 1);
            assert.equal(await panel.count(), 1);
          };

          await checkPair("Source control");
          await page.getByRole("tab", { name: "Workspace inspector" }).click();
          await checkPair("Workspace inspector");
          assert.deepEqual(errors, []);
        } finally {
          await context.close();
        }
      },
    );

    await t.test(
      "collapsing active worktree agents excludes hidden rows from ArrowDown and tabIndex=0",
      async () => {
        const { page, context, errors } = await openFixture(
          "features/worktrees/WorktreeNavigator:DesktopDefault",
        );
        try {
          await page.getByRole("button", { name: "2 agents" }).click();
          assert.equal(
            await page.locator('[data-slot="session-row"][data-worktree-id="oak"]').count(),
            0,
          );

          const tabbableRows = await page.evaluate(() =>
            Array.from(document.querySelectorAll('[data-slot="session-row"]'))
              .filter((el) => el.getAttribute("tabindex") === "0")
              .map(
                (el) =>
                  `${el.getAttribute("data-worktree-id")}/${el.getAttribute("data-session-id")}`,
              ),
          );
          assert.deepEqual(tabbableRows, ["pine/main"]);

          const filter = page.getByLabel("Filter worktrees and sessions");
          await filter.focus();
          await page.keyboard.press("ArrowDown");
          const focused = await page.evaluate(() => {
            const el = document.activeElement;
            return el?.getAttribute("data-slot") === "session-row"
              ? `${el.getAttribute("data-worktree-id")}/${el.getAttribute("data-session-id")}`
              : null;
          });
          assert.equal(focused, "pine/main");
          assert.deepEqual(errors, []);
        } finally {
          await context.close();
        }
      },
    );

    await t.test(
      "active worktree expander is disabled while filtering and clearing search preserves expanded state",
      async () => {
        const { page, context, errors } = await openFixture(
          "features/worktrees/WorktreeNavigator:DesktopDefault",
        );
        try {
          const filter = page.getByLabel("Filter worktrees and sessions");
          await filter.fill("oak");
          const expander = page.getByRole("button", { name: "2 agents" });
          assert.equal(await expander.isDisabled(), true);
          await expander.click({ force: true });
          assert.equal(
            await page.locator('[data-slot="session-row"][data-worktree-id="oak"]').count(),
            2,
          );

          await filter.fill("");
          assert.equal(await expander.isDisabled(), false);
          assert.equal(await expander.getAttribute("aria-expanded"), "true");
          assert.equal(
            await page.locator('[data-slot="session-row"][data-worktree-id="oak"]').count(),
            2,
          );
          assert.deepEqual(errors, []);
        } finally {
          await context.close();
        }
      },
    );

    await t.test(
      "retry recovery completes across simulated loading instead of stranding host in reconnecting",
      async () => {
        const { page, context, errors } = await openFixture("workbench/Workbench:Interactive");
        try {
          await page.clock.install();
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
          assert.equal(
            await page
              .locator('[data-slot="workspace-inspector"]')
              .getAttribute("data-inspector-kind"),
            "ready",
          );
          assert.deepEqual(errors, []);
        } finally {
          await context.close();
        }
      },
    );

    await t.test(
      "newer host loss invalidates stale pending retry completion for the same host",
      async () => {
        const { page, context, errors } = await openFixture("workbench/Workbench:Interactive");
        try {
          await page.clock.install();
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
          assert.equal(await page.locator('[data-slot="workbench-host-unavailable"]').count(), 1);
          assert.equal(await page.locator('[data-slot="demo-session-stand-in"]').count(), 0);
          assert.equal(
            await page
              .locator('[data-slot="workspace-inspector"]')
              .getAttribute("data-inspector-kind"),
            "host-unavailable",
          );
          assert.deepEqual(errors, []);
        } finally {
          await context.close();
        }
      },
    );

    await t.test(
      "filter shortcuts do not escape while the medium-width inspector overlay is open",
      async () => {
        const { page, context, errors } = await openFixture("workbench/Workbench:Width720");
        try {
          await page.getByRole("button", { name: "Toggle inspector" }).click();
          const overlay = page.locator('[data-slot="workbench-inspector-overlay"]');
          await overlay.waitFor();

          await page.keyboard.press("Control+f");
          let insideOverlay = await page.evaluate(() => {
            const dlg = document.querySelector('[data-slot="workbench-inspector-overlay"]');
            return Boolean(dlg && dlg.contains(document.activeElement));
          });
          assert.equal(await overlay.count(), 1);
          assert.equal(
            insideOverlay,
            true,
            "Control+f should not pull focus behind open inspector",
          );

          await page.keyboard.press("/");
          insideOverlay = await page.evaluate(() => {
            const dlg = document.querySelector('[data-slot="workbench-inspector-overlay"]');
            return Boolean(dlg && dlg.contains(document.activeElement));
          });
          assert.equal(insideOverlay, true, "'/' should not pull focus behind open inspector");
          assert.deepEqual(errors, []);
        } finally {
          await context.close();
        }
      },
    );

    await t.test(
      "OverlayDrawer Tab trap excludes roving tabIndex=-1 session rows and wraps inside drawer",
      async () => {
        const { page, context, errors } = await openFixture("workbench/Workbench:Width320");
        try {
          await page.getByRole("button", { name: "Toggle navigator" }).click();
          const overlay = page.locator('[data-slot="workbench-navigator-overlay"]');
          await overlay.waitFor();

          const filter = overlay.getByLabel("Filter worktrees and sessions");
          await filter.fill("pine");
          assert.equal(await overlay.locator('[data-slot="session-row"]').count(), 2);

          await page.keyboard.press("ArrowDown");
          const onPineMain = await page.evaluate(() => {
            const el = document.activeElement;
            return `${el?.getAttribute("data-worktree-id")}/${el?.getAttribute("data-session-id")}`;
          });
          assert.equal(onPineMain, "pine/main");

          await page.keyboard.press("Tab");
          const afterTab = await page.evaluate(() => {
            const dlg = document.querySelector('[data-slot="workbench-navigator-overlay"]');
            return {
              inside: Boolean(dlg && dlg.contains(document.activeElement)),
              label: document.activeElement?.getAttribute("aria-label") ?? null,
              role: document.activeElement?.getAttribute("role") ?? null,
              tabIndex:
                document.activeElement instanceof HTMLElement
                  ? document.activeElement.tabIndex
                  : null,
            };
          });
          assert.equal(
            afterTab.inside,
            true,
            "Tab must remain trapped inside narrow overlay drawer",
          );
          assert.ok(afterTab.tabIndex !== -1, "Tab must not land on a roving tabIndex=-1 row");
          assert.deepEqual(errors, []);
        } finally {
          await context.close();
        }
      },
    );
  });
});
