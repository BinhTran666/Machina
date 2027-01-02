import { expect as fixtureExpect, test as fixtureTest } from "../../support/fixture-page";
import { expect as appExpect, test as appTest } from "../../support/desktop-app-page";
import { openWorktreeAndStartSession } from "../../support/production-scenarios";
import { createProgrammableHostBridge } from "../../support/programmable-host-bridge";

fixtureTest.describe("narrow active session picker fixture regressions", () => {
  fixtureTest(
    "Narrow390 displays compact active provider without Select agent fallback or overflow in dark and light themes",
    async ({ openFixture }) => {
      for (const theme of ["dark", "light"] as const) {
        const { page, context, assertNoErrors } = await openFixture("app/DesktopApp:Narrow390", {
          theme,
          viewport: { width: 640, height: 860 },
        });
        try {
          const trigger = page.locator("[data-agent-picker-trigger]");
          await fixtureExpect(trigger).toBeVisible();
          await fixtureExpect(trigger).toContainText("Windows");
          await fixtureExpect(trigger).toContainText("OpenCode · Work");
          await fixtureExpect(trigger).not.toContainText("Select agent");

          const metrics = await page.evaluate(() => {
            const pane = document.querySelector("[data-chat-pane]");
            const send = document.querySelector("[data-chat-send]");
            const triggerEl = document.querySelector("[data-agent-picker-trigger]");
            const paneRect = pane?.getBoundingClientRect();
            const sendRect = send?.getBoundingClientRect();
            const triggerRect = triggerEl?.getBoundingClientRect();
            return {
              overflow: pane ? pane.scrollWidth - pane.clientWidth : 999,
              sendInside:
                paneRect && sendRect
                  ? sendRect.right <= paneRect.right + 1 && sendRect.bottom <= paneRect.bottom + 1
                  : false,
              triggerInside:
                paneRect && triggerRect ? triggerRect.right <= paneRect.right + 1 : false,
            };
          });
          fixtureExpect(metrics.overflow, `Narrow390 ${theme} overflow`).toBeLessThanOrEqual(1);
          fixtureExpect(metrics.sendInside, `Narrow390 ${theme} send clipped`).toBe(true);
          fixtureExpect(metrics.triggerInside, `Narrow390 ${theme} trigger clipped`).toBe(true);
          assertNoErrors();
        } finally {
          await context.close();
        }
      }
    },
  );

  fixtureTest(
    "DisconnectedState keeps active provider label visible when discovery fails offline",
    async ({ openFixture }) => {
      const { page, assertNoErrors } = await openFixture("app/DesktopApp:DisconnectedState", {
        theme: "dark",
        viewport: { width: 1280, height: 860 },
      });
      await fixtureExpect(page.locator("[data-live-disconnected-banner]")).toBeVisible();
      const trigger = page.locator("[data-agent-picker-trigger]");
      await fixtureExpect(trigger).toBeVisible();
      await fixtureExpect(trigger).toContainText("OpenCode · Work");
      await fixtureExpect(trigger).not.toContainText("Select agent");
      assertNoErrors();
    },
  );
});

appTest.describe("real mounted entry narrow active provider regression", () => {
  appTest(
    "keeps compact selected provider visible at 390px after launch, reload, and offline disconnect",
    async ({ openDesktopApp }) => {
      const bridge = createProgrammableHostBridge();
      try {
        const { page, assertNoErrors } = await openDesktopApp({
          backend: bridge.backend,
          viewport: { width: 390, height: 760 },
        });
        await openWorktreeAndStartSession(page, {
          worktreeId: "Oak/a",
          providerLabel: "OpenCode Work",
        });

        const trigger = page.locator("[data-agent-picker-trigger]");
        await appExpect(trigger).toBeVisible();
        await appExpect(trigger).toContainText("Windows");
        await appExpect(trigger).toContainText("OpenCode · OpenCode Work");
        await appExpect(trigger).not.toContainText("Select agent");

        const overflow = await page.evaluate(() => {
          const pane = document.querySelector("[data-chat-pane]");
          return pane ? pane.scrollWidth - pane.clientWidth : 999;
        });
        appExpect(overflow).toBeLessThanOrEqual(1);

        // Reload while connected: trigger stays bound to active provider, never Select agent.
        await page.reload();
        await appExpect(
          page.locator('[data-chat-pane][data-chat-connection-status="ready"]'),
        ).toBeVisible();
        await appExpect(trigger).toContainText("OpenCode · OpenCode Work");
        await appExpect(trigger).not.toContainText("Select agent");

        // Disconnect and reload while offline (agent_host_discover fails): still shows bound provider.
        bridge.setDisconnected(true);
        await appExpect(page.locator("[data-live-disconnected-banner]")).toBeVisible();
        await page.reload();
        await appExpect(page.locator("[data-live-disconnected-banner]")).toBeVisible();
        await appExpect(trigger).toContainText("OpenCode · OpenCode Work");
        await appExpect(trigger).not.toContainText("Select agent");

        assertNoErrors();
      } finally {
        bridge.close();
      }
    },
  );

  appTest(
    "closes narrow overlay drawer on Add worktree and scrolls launch form at 420x450",
    async ({ openDesktopApp }) => {
      const bridge = createProgrammableHostBridge();
      try {
        const { page, assertNoErrors } = await openDesktopApp({
          backend: bridge.backend,
          viewport: { width: 390, height: 760 },
        });
        await openWorktreeAndStartSession(page, {
          worktreeId: "configured-wt-id",
          providerLabel: "OpenCode Work",
        });

        await page
          .getByRole("button", { name: /navigator/i })
          .first()
          .click();
        await appExpect(page.locator('[data-slot="workbench-navigator-overlay"]')).toBeVisible();
        await page.locator("[data-open-worktree-button]").click();
        await appExpect(page.locator('[data-slot="workbench-navigator-overlay"]')).toHaveCount(0);
        const input = page.getByLabel("Worktree ID");
        await appExpect(input).toBeVisible();
        await input.fill("second-wt");

        await page.setViewportSize({ width: 420, height: 450 });
        await input.fill("");
        const submit = page
          .locator('[data-slot="worktree-launch-panel"]')
          .getByRole("button", { name: "Open worktree" });
        await submit.scrollIntoViewIfNeeded();
        await submit.click();
        await appExpect(page.getByText("Enter a non-empty worktree ID.")).toBeVisible();
        await submit.scrollIntoViewIfNeeded();
        await appExpect(submit).toBeInViewport();
        await input.fill("second-wt");
        await submit.click();
        await appExpect(page.locator("[data-agent-picker-panel]")).toBeVisible();
        assertNoErrors();
      } finally {
        bridge.close();
      }
    },
  );
});
