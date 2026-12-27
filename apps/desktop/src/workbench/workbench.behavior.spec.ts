import type { Page } from "@playwright/test";
import { expect, test } from "../test-support/fixture-page";

type ActiveSnapshot = {
  readonly rowWorktree: string | null;
  readonly rowSession: string | null;
  readonly rowCurrent: string | null;
  readonly headerText: string | null;
  readonly standinWorktree: string | null;
  readonly standinSession: string | null;
  readonly standinComposite: string | null;
  readonly standinInstance: string | null;
  readonly standinMounts: string | null;
  readonly inspectorKind: string | null;
  readonly inspectorText: string;
};

async function readActiveSnapshot(page: Page): Promise<ActiveSnapshot> {
  return page.evaluate(() => {
    const activeRow = document.querySelector('[data-slot="session-row"][data-active="true"]');
    const headerSession = document.querySelector('[data-slot="header-session-id"]');
    const standinWorktree = document.querySelector('[data-slot="standin-worktree-id"]');
    const standinSession = document.querySelector('[data-slot="standin-session-id"]');
    const standinComposite = document.querySelector('[data-slot="standin-composite-id"]');
    const standinInstance = document.querySelector('[data-slot="standin-instance-id"]');
    const standinMounts = document.querySelector('[data-slot="standin-mount-count"]');
    const inspector = document.querySelector('[data-slot="workspace-inspector"]');
    return {
      rowWorktree: activeRow?.getAttribute("data-worktree-id") ?? null,
      rowSession: activeRow?.getAttribute("data-session-id") ?? null,
      rowCurrent: activeRow?.getAttribute("aria-current") ?? null,
      headerText: headerSession?.textContent?.trim() ?? null,
      standinWorktree: standinWorktree?.textContent?.trim() ?? null,
      standinSession: standinSession?.textContent?.trim() ?? null,
      standinComposite: standinComposite?.textContent?.trim() ?? null,
      standinInstance: standinInstance?.textContent?.trim() ?? null,
      standinMounts: standinMounts?.textContent?.trim() ?? null,
      inspectorKind: inspector?.getAttribute("data-inspector-kind") ?? null,
      inspectorText: inspector?.textContent ?? "",
    };
  });
}

test.describe("workbench interactive browser suite", () => {
  test("manual walkthrough: filter, clear, keyboard select pine/main, collapse, restore, resize, host loss, retry", async ({
    openFixture,
  }) => {
    const { page, assertNoErrors } = await openFixture("workbench/Workbench:Interactive");
    const initial = await readActiveSnapshot(page);
    expect(initial.rowWorktree).toBe("oak");
    expect(initial.rowSession).toBe("main");
    expect(initial.standinComposite).toBe("oak/main");
    expect(initial.inspectorKind).toBe("ready");

    // Select oak/review
    await page
      .locator('[data-slot="session-row"][data-worktree-id="oak"][data-session-id="review"]')
      .click();
    const oakReview = await readActiveSnapshot(page);
    expect(oakReview.rowWorktree).toBe("oak");
    expect(oakReview.rowSession).toBe("review");
    expect(oakReview.rowCurrent).toBe("true");
    expect(oakReview.headerText).toBe("oak / review");
    expect(oakReview.standinComposite).toBe("oak/review");
    expect(oakReview.inspectorText).toMatch(/Audit theme tokens/);

    // Filter oak/review out; selection must stay oak/review
    const filter = page.getByLabel("Filter worktrees and sessions");
    await filter.fill("fix/wsl-relay");
    const visibleRows = await page.locator('[data-slot="session-row"]').count();
    expect(visibleRows).toBe(2);
    await page.getByText("Active session hidden by filter").waitFor();
    const whileFiltered = await readActiveSnapshot(page);
    expect(whileFiltered.headerText).toBe("oak / review");
    expect(whileFiltered.standinComposite).toBe("oak/review");
    expect(whileFiltered.inspectorText).toMatch(/Audit theme tokens/);

    // Zero matches
    await filter.fill("zzz-no-such-branch");
    await page.getByText("No matching worktrees or sessions").waitFor();
    expect(await page.locator('[data-slot="session-row"]').count()).toBe(0);
    const whileEmpty = await readActiveSnapshot(page);
    expect(whileEmpty.standinComposite).toBe("oak/review");

    // Clear filter
    await page.getByRole("button", { name: "Clear filter" }).first().click();
    expect(await filter.inputValue()).toBe("");
    expect(await page.locator('[data-slot="session-row"]').count()).toBeGreaterThanOrEqual(5);

    // Navigate to pine/main using keyboard only from the filter input
    await filter.focus();
    await page.keyboard.press("ArrowDown");
    for (let step = 0; step < 6; step += 1) {
      const focusedPair = await page.evaluate(() => {
        const el = document.activeElement;
        return el?.getAttribute("data-slot") === "session-row"
          ? `${el.getAttribute("data-worktree-id")}/${el.getAttribute("data-session-id")}`
          : null;
      });
      if (focusedPair === "pine/main") break;
      await page.keyboard.press("ArrowDown");
    }
    await page.keyboard.press("Enter");
    const pineMain = await readActiveSnapshot(page);
    expect(pineMain.rowWorktree).toBe("pine");
    expect(pineMain.rowSession).toBe("main");
    expect(pineMain.headerText).toBe("pine / main");
    expect(pineMain.standinWorktree).toBe("pine");
    expect(pineMain.standinSession).toBe("main");
    expect(pineMain.standinComposite).toBe("pine/main");
    expect(pineMain.inspectorText).toMatch(/fix\/wsl-relay-reconnect/);
    expect(pineMain.inspectorText).toMatch(/WSL2/);

    // Collapse both side panes, verify center stays usable, then restore
    await page.getByRole("button", { name: "Toggle navigator" }).click();
    await page.getByRole("button", { name: "Toggle inspector" }).click();
    expect(await page.locator('[data-slot="workbench-navigator-pane"]').count()).toBe(0);
    expect(await page.locator('[data-slot="workbench-inspector-pane"]').count()).toBe(0);
    const collapsedCenter = await page.locator('[data-slot="workbench-center-pane"]').boundingBox();
    if (!collapsedCenter) {
      throw new Error("Expected collapsed center pane bounding box");
    }
    expect(collapsedCenter.width).toBeGreaterThan(1100);

    await page.getByRole("button", { name: "Toggle navigator" }).click();
    await page.getByRole("button", { name: "Toggle inspector" }).click();
    expect(await page.locator('[data-slot="workbench-navigator-pane"]').count()).toBe(1);
    expect(await page.locator('[data-slot="workbench-inspector-pane"]').count()).toBe(1);

    // Resize navigator via pointer drag
    const navHandle = page.getByRole("separator", { name: "Resize navigator pane" });
    const navBefore = Number(await navHandle.getAttribute("aria-valuenow"));
    const navHandleBox = await navHandle.boundingBox();
    if (!navHandleBox) {
      throw new Error("Expected navigator resize handle bounding box");
    }
    await page.mouse.move(
      navHandleBox.x + navHandleBox.width / 2,
      navHandleBox.y + navHandleBox.height / 2,
    );
    await page.mouse.down();
    await page.mouse.move(
      navHandleBox.x + navHandleBox.width / 2 + 48,
      navHandleBox.y + navHandleBox.height / 2,
    );
    await page.mouse.up();
    const navAfter = Number(await navHandle.getAttribute("aria-valuenow"));
    expect(navAfter, `Expected navigator width > ${navBefore}, got ${navAfter}`).toBeGreaterThan(
      navBefore,
    );

    // Resize inspector via keyboard
    const inspHandle = page.getByRole("separator", { name: "Resize inspector pane" });
    const inspBefore = Number(await inspHandle.getAttribute("aria-valuenow"));
    await inspHandle.focus();
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("Shift+ArrowLeft");
    const inspAfter = Number(await inspHandle.getAttribute("aria-valuenow"));
    expect(inspAfter, `Expected inspector width > ${inspBefore}, got ${inspAfter}`).toBeGreaterThan(
      inspBefore,
    );

    // Simulate host loss on pine and verify no stale center/inspector content and paused row label
    await page.getByRole("button", { name: "Simulate pine loss" }).click();
    await page.locator('[data-slot="workbench-host-unavailable"]').waitFor();
    expect(await page.locator('[data-slot="demo-session-stand-in"]').count()).toBe(0);
    const unavailable = await readActiveSnapshot(page);
    expect(unavailable.inspectorKind).toBe("host-unavailable");
    expect(unavailable.inspectorText).not.toMatch(/Stabilize relay reconnect/);
    const pineRowWhileOffline = await page
      .locator('[data-slot="session-row"][data-worktree-id="pine"][data-session-id="main"]')
      .textContent();
    expect(pineRowWhileOffline ?? "").toMatch(/Paused/);

    // Explicit retry and recovery
    await page.getByRole("button", { name: "Retry connection" }).click();
    await page.locator('[data-slot="demo-session-stand-in"]').waitFor();
    const recovered = await readActiveSnapshot(page);
    expect(recovered.standinComposite).toBe("pine/main");
    expect(recovered.inspectorKind).toBe("ready");
    expect(recovered.inspectorText).toMatch(/Stabilize relay reconnect/);
    const pineRowAfterRetry = await page
      .locator('[data-slot="session-row"][data-worktree-id="pine"][data-session-id="main"]')
      .textContent();
    expect(pineRowAfterRetry ?? "").toMatch(/Waiting/);

    assertNoErrors();
  });

  test("renderSession keeps typed marker and same instance across collapse, resize, and valid session switch", async ({
    openFixture,
  }) => {
    const { page, assertNoErrors } = await openFixture("workbench/Workbench:Interactive");
    const before = await readActiveSnapshot(page);
    expect(before.standinComposite).toBe("oak/main");
    expect(before.standinMounts).toBe("1");

    const marker = page.getByLabel("Session marker");
    await marker.fill("PERSIST-MARKER-42");

    // Collapse, restore, resize
    await page.getByRole("button", { name: "Toggle navigator" }).click();
    await page.getByRole("button", { name: "Toggle inspector" }).click();
    expect(await marker.inputValue()).toBe("PERSIST-MARKER-42");
    await page.getByRole("button", { name: "Toggle navigator" }).click();
    await page.getByRole("button", { name: "Toggle inspector" }).click();

    const navHandle = page.getByRole("separator", { name: "Resize navigator pane" });
    await navHandle.focus();
    await page.keyboard.press("Shift+ArrowRight");
    expect(await marker.inputValue()).toBe("PERSIST-MARKER-42");

    // Switch valid session oak/main -> pine/main
    await page
      .locator('[data-slot="session-row"][data-worktree-id="pine"][data-session-id="main"]')
      .click();
    const after = await readActiveSnapshot(page);
    expect(after.standinComposite).toBe("pine/main");
    expect(after.standinInstance).toBe(before.standinInstance);
    expect(after.standinMounts).toBe("1");
    expect(await marker.inputValue()).toBe("PERSIST-MARKER-42");

    assertNoErrors();
  });

  test("reorder list, active removal, and late stale oak race keep state consistent", async ({
    openFixture,
  }) => {
    const { page, assertNoErrors } = await openFixture("workbench/Workbench:Interactive");
    await page
      .locator('[data-slot="session-row"][data-worktree-id="pine"][data-session-id="main"]')
      .click();

    // Reorder list
    await page.getByRole("button", { name: "Reorder list" }).click();
    const afterReorder = await readActiveSnapshot(page);
    expect(afterReorder.rowWorktree).toBe("pine");
    expect(afterReorder.rowSession).toBe("main");
    expect(afterReorder.headerText).toBe("pine / main");
    expect(afterReorder.standinComposite).toBe("pine/main");
    expect(afterReorder.inspectorText).toMatch(/fix\/wsl-relay-reconnect/);

    // Simulate stale oak/review race after pine/main
    await page.getByRole("button", { name: "Simulate stale oak" }).click();
    await page
      .locator('[data-slot="demo-race-notice"]')
      .filter({ hasText: "Blocked stale oak/review response; kept pine/main." })
      .waitFor();
    const afterRace = await readActiveSnapshot(page);
    expect(afterRace.standinComposite).toBe("pine/main");
    expect(afterRace.headerText).toBe("pine / main");

    // Remove active worktree clears stale details and center
    await page.getByRole("button", { name: "Remove active" }).click();
    await page.locator('[data-slot="workbench-empty-state"]').waitFor();
    expect(await page.locator('[data-slot="demo-session-stand-in"]').count()).toBe(0);
    const afterRemove = await readActiveSnapshot(page);
    expect(afterRemove.inspectorKind).toBe("none");
    expect(afterRemove.inspectorText).not.toMatch(/fix\/wsl-relay-reconnect/);

    // Selecting another valid session restores both cleanly
    await page
      .locator('[data-slot="session-row"][data-worktree-id="oak"][data-session-id="review"]')
      .click();
    const restored = await readActiveSnapshot(page);
    expect(restored.standinComposite).toBe("oak/review");
    expect(restored.inspectorKind).toBe("ready");

    assertNoErrors();
  });

  test("responsive widths avoid horizontal overflow, long branch truncates, panes scroll independently", async ({
    openFixture,
  }) => {
    for (const fixtureId of [
      "workbench/Workbench:Width320",
      "workbench/Workbench:Width390",
      "workbench/Workbench:Width720",
      "workbench/Workbench:DesktopActive",
    ]) {
      const { page, context, assertNoErrors } = await openFixture(fixtureId);
      try {
        const metrics = await page.evaluate(() => {
          const root = document.querySelector('[data-slot="workbench-root"]');
          return {
            docOverflow:
              document.documentElement.scrollWidth - document.documentElement.clientWidth,
            rootOverflow: root ? root.scrollWidth - root.clientWidth : -1,
            tier: root?.getAttribute("data-viewport-tier") ?? null,
          };
        });
        expect(
          metrics.docOverflow,
          `${fixtureId}: document overflows horizontally by ${metrics.docOverflow}px`,
        ).toBeLessThanOrEqual(0);
        expect(
          metrics.rootOverflow,
          `${fixtureId}: workbench root overflows horizontally by ${metrics.rootOverflow}px`,
        ).toBeLessThanOrEqual(0);

        if (fixtureId.endsWith("Width320")) {
          expect(metrics.tier).toBe("narrow");
          const navToggle = page.getByRole("button", { name: "Toggle navigator" });
          await navToggle.focus();
          await navToggle.click();
          const overlay = page.locator('[data-slot="workbench-navigator-overlay"]');
          await overlay.waitFor();
          expect(await overlay.getAttribute("role")).toBe("dialog");
          expect(await overlay.getAttribute("aria-modal")).toBe("true");

          // Esc clears non-empty filter first without closing overlay; second Esc closes & restores focus.
          const filterInput = overlay.getByLabel("Filter worktrees and sessions");
          await filterInput.fill("pine");
          await page.keyboard.press("Escape");
          expect(await filterInput.inputValue()).toBe("");
          expect(await overlay.count()).toBe(1);
          await page.keyboard.press("Escape");
          expect(await overlay.count()).toBe(0);
          const restoredFocusLabel = await page.evaluate(
            () => document.activeElement?.getAttribute("aria-label") ?? null,
          );
          expect(restoredFocusLabel).toBe("Toggle navigator");
        }

        if (fixtureId.endsWith("DesktopActive")) {
          expect(metrics.tier).toBe("wide");
          // Check long branch truncation on cedar
          const truncation = await page.evaluate(() => {
            const labels = Array.from(document.querySelectorAll('[data-slot="truncated-label"]'));
            const cedar = labels.find((el) =>
              el.textContent?.includes("exponential-backoff-and-wsl-relay-handshake"),
            );
            return cedar
              ? {
                  scrollWidth: cedar.scrollWidth,
                  clientWidth: cedar.clientWidth,
                  title: cedar.getAttribute("title"),
                }
              : null;
          });
          if (!truncation) {
            throw new Error("Expected cedar long branch label to be rendered");
          }
          expect(
            truncation.scrollWidth,
            "Expected cedar long branch label to truncate",
          ).toBeGreaterThan(truncation.clientWidth);
          expect(truncation.title ?? "").toMatch(/exponential-backoff/);

          // Force short viewport height so both center and navigator genuinely overflow.
          await page.evaluate(() => {
            const frame = document.getElementById("component-fixture-frame");
            const stage = frame?.firstElementChild;
            if (stage instanceof HTMLElement) {
              stage.classList.remove("h-[640px]");
              stage.style.height = "360px";
            }
          });

          // Independent scrolling between center and navigator
          const scrollResult = await page.evaluate(() => {
            const center = document.querySelector('[data-slot="workbench-center-scroll"]');
            const nav = document.querySelector(
              '[data-slot="workbench-navigator-pane"] [data-slot="worktree-navigator-list"]',
            );
            if (!center || !nav) return null;
            const centerMax = center.scrollHeight - center.clientHeight;
            const navMax = nav.scrollHeight - nav.clientHeight;
            center.scrollTop = 120;
            const centerAfter = center.scrollTop;
            const navAfterCenter = nav.scrollTop;
            nav.scrollTop = 80;
            const navAfter = nav.scrollTop;
            const centerAfterNav = center.scrollTop;
            return {
              centerMax,
              navMax,
              centerAfter,
              navAfterCenter,
              navAfter,
              centerAfterNav,
            };
          });
          if (!scrollResult) {
            throw new Error("Expected scrollable center and navigator regions");
          }
          expect(
            scrollResult.centerMax,
            "Expected center pane to overflow vertically",
          ).toBeGreaterThan(0);
          expect(
            scrollResult.navMax,
            "Expected navigator pane to overflow vertically",
          ).toBeGreaterThan(0);
          expect(
            scrollResult.centerAfter,
            `Expected center pane to scroll, got scrollTop=${scrollResult.centerAfter}`,
          ).toBeGreaterThan(0);
          expect(
            scrollResult.navAfter,
            `Expected navigator pane to scroll, got scrollTop=${scrollResult.navAfter}`,
          ).toBeGreaterThan(0);
          expect(scrollResult.navAfterCenter).toBe(0);
          expect(scrollResult.centerAfterNav).toBe(scrollResult.centerAfter);
        }

        assertNoErrors();
      } finally {
        await context.close();
      }
    }
  });

  test("dark, light, and high-contrast themes render distinctly without errors", async ({
    openFixture,
  }) => {
    const backgrounds = new Map<string, string>();
    const themes = ["dark", "light", "high-contrast"] as const;
    for (const theme of themes) {
      const { page, context, assertNoErrors } = await openFixture(
        "workbench/Workbench:Interactive",
        { theme },
      );
      try {
        const info = await page.evaluate(() => ({
          dataTheme: document.documentElement.dataset.theme ?? null,
          bg: getComputedStyle(document.body).backgroundColor,
        }));
        backgrounds.set(theme, info.bg);
        assertNoErrors();
      } finally {
        await context.close();
      }
    }
    expect(new Set(backgrounds.values()).size).toBe(3);
  });

  test("bounded session slot keeps tall chat Send button visible and transcript scrollable", async ({
    openFixture,
  }) => {
    const { page, assertNoErrors } = await openFixture(
      "workbench/Workbench:BoundedChatSlotRegression",
      { viewport: { width: 1280, height: 800 } },
    );
    const metrics = await page.evaluate(() => {
      const root = document.querySelector('[data-slot="workbench-root"]');
      const slot = document.querySelector('[data-slot="workbench-session-slot"]');
      const transcript = document.querySelector('[data-slot="tall-chat-transcript"]');
      const send = document.querySelector('[data-slot="tall-chat-send"]');
      if (!root || !slot || !transcript || !send) return null;
      const rootRect = root.getBoundingClientRect();
      const slotRect = slot.getBoundingClientRect();
      const sendRect = send.getBoundingClientRect();
      return {
        rootBottom: rootRect.bottom,
        rootHeight: rootRect.height,
        slotHeight: slotRect.height,
        sendBottom: sendRect.bottom,
        transcriptScrollable: transcript.scrollHeight > transcript.clientHeight,
        transcriptScrollHeight: transcript.scrollHeight,
        transcriptClientHeight: transcript.clientHeight,
      };
    });
    if (!metrics) {
      throw new Error("Expected bounded slot regression elements");
    }
    expect(
      metrics.slotHeight,
      `Expected session slot height (${metrics.slotHeight}) <= root height (${metrics.rootHeight})`,
    ).toBeLessThanOrEqual(metrics.rootHeight);
    expect(
      metrics.sendBottom,
      `Expected Send bottom (${metrics.sendBottom}) <= root bottom (${metrics.rootBottom})`,
    ).toBeLessThanOrEqual(metrics.rootBottom + 1);
    expect(
      metrics.transcriptScrollable,
      `Expected transcript to scroll internally (${metrics.transcriptScrollHeight} > ${metrics.transcriptClientHeight})`,
    ).toBe(true);
    assertNoErrors();
  });

  test("maximizing both side panes at 1166px then shrinking to 970px keeps center >= 300px", async ({
    openFixture,
  }) => {
    const { page, assertNoErrors } = await openFixture("workbench/Workbench:Interactive", {
      viewport: { width: 1200, height: 800 },
    });
    // Make fixture frame responsive to viewport width for shrink check.
    await page.evaluate(() => {
      const frame = document.getElementById("component-fixture-frame");
      if (frame) frame.style.width = "100%";
    });
    await page.setViewportSize({ width: 1232, height: 800 });

    const navHandle = page.getByRole("separator", { name: "Resize navigator pane" });
    const inspHandle = page.getByRole("separator", { name: "Resize inspector pane" });
    await expect(navHandle).toHaveAttribute("aria-valuemax", "400");
    await navHandle.focus();
    await page.keyboard.press("End");
    await expect(navHandle).toHaveAttribute("aria-valuenow", "400");
    await inspHandle.focus();
    await page.keyboard.press("End");
    await expect(inspHandle).toHaveAttribute("aria-valuenow", "420");

    // Shrink viewport so workbench root inner width is 970 CSS px (64px fixture padding + 2px border).
    await page.setViewportSize({ width: 1036, height: 800 });
    await expect
      .poll(async () =>
        page.evaluate(() => {
          const root = document.querySelector('[data-slot="workbench-root"]');
          return root ? Math.round(root.getBoundingClientRect().width) : Number.POSITIVE_INFINITY;
        }),
      )
      .toBeLessThanOrEqual(972);
    await expect
      .poll(async () => Number(await navHandle.getAttribute("aria-valuenow")))
      .toBeLessThan(400);

    const metrics = await page.evaluate(() => {
      const root = document.querySelector('[data-slot="workbench-root"]');
      const center = document.querySelector('[data-slot="workbench-center-pane"]');
      if (!root || !center) return null;
      return {
        rootWidth: root.getBoundingClientRect().width,
        centerWidth: center.getBoundingClientRect().width,
        rootOverflow: root.scrollWidth - root.clientWidth,
      };
    });
    if (!metrics) {
      throw new Error("Expected root and center pane");
    }
    expect(
      metrics.centerWidth,
      `At rootWidth=${metrics.rootWidth}, expected center >= 300px, got ${metrics.centerWidth}px`,
    ).toBeGreaterThanOrEqual(300);
    expect(
      metrics.rootOverflow,
      `Expected zero root horizontal overflow, got ${metrics.rootOverflow}px`,
    ).toBeLessThanOrEqual(0);
    assertNoErrors();
  });
});
