import assert from "node:assert/strict";
import test from "node:test";
import { withWorkbenchBrowser } from "./test-browser-session.mjs";

async function readActiveSnapshot(page) {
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

test("workbench interactive browser suite", async (t) => {
  await withWorkbenchBrowser(async ({ openFixture }) => {
    await t.test(
      "manual walkthrough: filter, clear, keyboard select pine/main, collapse, restore, resize, host loss, retry",
      async () => {
        const { page, context, errors } = await openFixture("workbench/Workbench:Interactive");
        try {
          const initial = await readActiveSnapshot(page);
          assert.equal(initial.rowWorktree, "oak");
          assert.equal(initial.rowSession, "main");
          assert.equal(initial.standinComposite, "oak/main");
          assert.equal(initial.inspectorKind, "ready");

          // Select oak/review
          await page
            .locator('[data-slot="session-row"][data-worktree-id="oak"][data-session-id="review"]')
            .click();
          const oakReview = await readActiveSnapshot(page);
          assert.equal(oakReview.rowWorktree, "oak");
          assert.equal(oakReview.rowSession, "review");
          assert.equal(oakReview.rowCurrent, "true");
          assert.equal(oakReview.headerText, "oak / review");
          assert.equal(oakReview.standinComposite, "oak/review");
          assert.match(oakReview.inspectorText, /Audit theme tokens/);

          // Filter oak/review out; selection must stay oak/review
          const filter = page.getByLabel("Filter worktrees and sessions");
          await filter.fill("fix/wsl-relay");
          const visibleRows = await page.locator('[data-slot="session-row"]').count();
          assert.equal(visibleRows, 2);
          await page.getByText("Active session hidden by filter").waitFor();
          const whileFiltered = await readActiveSnapshot(page);
          assert.equal(whileFiltered.headerText, "oak / review");
          assert.equal(whileFiltered.standinComposite, "oak/review");
          assert.match(whileFiltered.inspectorText, /Audit theme tokens/);

          // Zero matches
          await filter.fill("zzz-no-such-branch");
          await page.getByText("No matching worktrees or sessions").waitFor();
          assert.equal(await page.locator('[data-slot="session-row"]').count(), 0);
          const whileEmpty = await readActiveSnapshot(page);
          assert.equal(whileEmpty.standinComposite, "oak/review");

          // Clear filter
          await page.getByRole("button", { name: "Clear filter" }).first().click();
          assert.equal(await filter.inputValue(), "");
          assert.ok((await page.locator('[data-slot="session-row"]').count()) >= 5);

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
          assert.equal(pineMain.rowWorktree, "pine");
          assert.equal(pineMain.rowSession, "main");
          assert.equal(pineMain.headerText, "pine / main");
          assert.equal(pineMain.standinWorktree, "pine");
          assert.equal(pineMain.standinSession, "main");
          assert.equal(pineMain.standinComposite, "pine/main");
          assert.match(pineMain.inspectorText, /fix\/wsl-relay-reconnect/);
          assert.match(pineMain.inspectorText, /WSL2/);

          // Collapse both side panes, verify center stays usable, then restore
          await page.getByRole("button", { name: "Toggle navigator" }).click();
          await page.getByRole("button", { name: "Toggle inspector" }).click();
          assert.equal(await page.locator('[data-slot="workbench-navigator-pane"]').count(), 0);
          assert.equal(await page.locator('[data-slot="workbench-inspector-pane"]').count(), 0);
          const collapsedCenter = await page
            .locator('[data-slot="workbench-center-pane"]')
            .boundingBox();
          assert.ok(collapsedCenter && collapsedCenter.width > 1100);

          await page.getByRole("button", { name: "Toggle navigator" }).click();
          await page.getByRole("button", { name: "Toggle inspector" }).click();
          assert.equal(await page.locator('[data-slot="workbench-navigator-pane"]').count(), 1);
          assert.equal(await page.locator('[data-slot="workbench-inspector-pane"]').count(), 1);

          // Resize navigator via pointer drag
          const navHandle = page.getByRole("separator", { name: "Resize navigator pane" });
          const navBefore = Number(await navHandle.getAttribute("aria-valuenow"));
          const navHandleBox = await navHandle.boundingBox();
          assert.ok(navHandleBox);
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
          assert.ok(
            navAfter > navBefore,
            `Expected navigator width > ${navBefore}, got ${navAfter}`,
          );

          // Resize inspector via keyboard
          const inspHandle = page.getByRole("separator", { name: "Resize inspector pane" });
          const inspBefore = Number(await inspHandle.getAttribute("aria-valuenow"));
          await inspHandle.focus();
          await page.keyboard.press("ArrowLeft");
          await page.keyboard.press("Shift+ArrowLeft");
          const inspAfter = Number(await inspHandle.getAttribute("aria-valuenow"));
          assert.ok(
            inspAfter > inspBefore,
            `Expected inspector width > ${inspBefore}, got ${inspAfter}`,
          );

          // Simulate host loss on pine and verify no stale center/inspector content and paused row label
          await page.getByRole("button", { name: "Simulate pine loss" }).click();
          await page.locator('[data-slot="workbench-host-unavailable"]').waitFor();
          assert.equal(await page.locator('[data-slot="demo-session-stand-in"]').count(), 0);
          const unavailable = await readActiveSnapshot(page);
          assert.equal(unavailable.inspectorKind, "host-unavailable");
          assert.doesNotMatch(unavailable.inspectorText, /Stabilize relay reconnect/);
          const pineRowWhileOffline = await page
            .locator('[data-slot="session-row"][data-worktree-id="pine"][data-session-id="main"]')
            .textContent();
          assert.match(pineRowWhileOffline ?? "", /Paused/);

          // Explicit retry and recovery
          await page.getByRole("button", { name: "Retry connection" }).click();
          await page.locator('[data-slot="demo-session-stand-in"]').waitFor();
          const recovered = await readActiveSnapshot(page);
          assert.equal(recovered.standinComposite, "pine/main");
          assert.equal(recovered.inspectorKind, "ready");
          assert.match(recovered.inspectorText, /Stabilize relay reconnect/);
          const pineRowAfterRetry = await page
            .locator('[data-slot="session-row"][data-worktree-id="pine"][data-session-id="main"]')
            .textContent();
          assert.match(pineRowAfterRetry ?? "", /Waiting/);

          assert.deepEqual(errors, []);
        } finally {
          await context.close();
        }
      },
    );

    await t.test(
      "renderSession keeps typed marker and same instance across collapse, resize, and valid session switch",
      async () => {
        const { page, context, errors } = await openFixture("workbench/Workbench:Interactive");
        try {
          const before = await readActiveSnapshot(page);
          assert.equal(before.standinComposite, "oak/main");
          assert.equal(before.standinMounts, "1");

          const marker = page.getByLabel("Session marker");
          await marker.fill("PERSIST-MARKER-42");

          // Collapse, restore, resize
          await page.getByRole("button", { name: "Toggle navigator" }).click();
          await page.getByRole("button", { name: "Toggle inspector" }).click();
          assert.equal(await marker.inputValue(), "PERSIST-MARKER-42");
          await page.getByRole("button", { name: "Toggle navigator" }).click();
          await page.getByRole("button", { name: "Toggle inspector" }).click();

          const navHandle = page.getByRole("separator", { name: "Resize navigator pane" });
          await navHandle.focus();
          await page.keyboard.press("Shift+ArrowRight");
          assert.equal(await marker.inputValue(), "PERSIST-MARKER-42");

          // Switch valid session oak/main -> pine/main
          await page
            .locator('[data-slot="session-row"][data-worktree-id="pine"][data-session-id="main"]')
            .click();
          const after = await readActiveSnapshot(page);
          assert.equal(after.standinComposite, "pine/main");
          assert.equal(after.standinInstance, before.standinInstance);
          assert.equal(after.standinMounts, "1");
          assert.equal(await marker.inputValue(), "PERSIST-MARKER-42");

          assert.deepEqual(errors, []);
        } finally {
          await context.close();
        }
      },
    );

    await t.test(
      "reorder list, active removal, and late stale oak race keep state consistent",
      async () => {
        const { page, context, errors } = await openFixture("workbench/Workbench:Interactive");
        try {
          await page
            .locator('[data-slot="session-row"][data-worktree-id="pine"][data-session-id="main"]')
            .click();

          // Reorder list
          await page.getByRole("button", { name: "Reorder list" }).click();
          const afterReorder = await readActiveSnapshot(page);
          assert.equal(afterReorder.rowWorktree, "pine");
          assert.equal(afterReorder.rowSession, "main");
          assert.equal(afterReorder.headerText, "pine / main");
          assert.equal(afterReorder.standinComposite, "pine/main");
          assert.match(afterReorder.inspectorText, /fix\/wsl-relay-reconnect/);

          // Simulate stale oak/review race after pine/main
          await page.getByRole("button", { name: "Simulate stale oak" }).click();
          await page
            .locator('[data-slot="demo-race-notice"]')
            .filter({ hasText: "Blocked stale oak/review response; kept pine/main." })
            .waitFor();
          const afterRace = await readActiveSnapshot(page);
          assert.equal(afterRace.standinComposite, "pine/main");
          assert.equal(afterRace.headerText, "pine / main");

          // Remove active worktree clears stale details and center
          await page.getByRole("button", { name: "Remove active" }).click();
          await page.locator('[data-slot="workbench-empty-state"]').waitFor();
          assert.equal(await page.locator('[data-slot="demo-session-stand-in"]').count(), 0);
          const afterRemove = await readActiveSnapshot(page);
          assert.equal(afterRemove.inspectorKind, "none");
          assert.doesNotMatch(afterRemove.inspectorText, /fix\/wsl-relay-reconnect/);

          // Selecting another valid session restores both cleanly
          await page
            .locator('[data-slot="session-row"][data-worktree-id="oak"][data-session-id="review"]')
            .click();
          const restored = await readActiveSnapshot(page);
          assert.equal(restored.standinComposite, "oak/review");
          assert.equal(restored.inspectorKind, "ready");

          assert.deepEqual(errors, []);
        } finally {
          await context.close();
        }
      },
    );

    await t.test(
      "responsive widths avoid horizontal overflow, long branch truncates, panes scroll independently",
      async () => {
        for (const fixtureId of [
          "workbench/Workbench:Width320",
          "workbench/Workbench:Width390",
          "workbench/Workbench:Width720",
          "workbench/Workbench:DesktopActive",
        ]) {
          const { page, context, errors } = await openFixture(fixtureId);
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
            assert.ok(
              metrics.docOverflow <= 0,
              `${fixtureId}: document overflows horizontally by ${metrics.docOverflow}px`,
            );
            assert.ok(
              metrics.rootOverflow <= 0,
              `${fixtureId}: workbench root overflows horizontally by ${metrics.rootOverflow}px`,
            );

            if (fixtureId.endsWith("Width320")) {
              assert.equal(metrics.tier, "narrow");
              const navToggle = page.getByRole("button", { name: "Toggle navigator" });
              await navToggle.focus();
              await navToggle.click();
              const overlay = page.locator('[data-slot="workbench-navigator-overlay"]');
              await overlay.waitFor();
              assert.equal(await overlay.getAttribute("role"), "dialog");
              assert.equal(await overlay.getAttribute("aria-modal"), "true");

              // Esc clears non-empty filter first without closing overlay; second Esc closes & restores focus.
              const filterInput = overlay.getByLabel("Filter worktrees and sessions");
              await filterInput.fill("pine");
              await page.keyboard.press("Escape");
              assert.equal(await filterInput.inputValue(), "");
              assert.equal(await overlay.count(), 1);
              await page.keyboard.press("Escape");
              assert.equal(await overlay.count(), 0);
              const restoredFocusLabel = await page.evaluate(
                () => document.activeElement?.getAttribute("aria-label") ?? null,
              );
              assert.equal(restoredFocusLabel, "Toggle navigator");
            }

            if (fixtureId.endsWith("DesktopActive")) {
              assert.equal(metrics.tier, "wide");
              // Check long branch truncation on cedar
              const truncation = await page.evaluate(() => {
                const labels = Array.from(
                  document.querySelectorAll('[data-slot="truncated-label"]'),
                );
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
              assert.ok(truncation, "Expected cedar long branch label to be rendered");
              assert.ok(
                truncation.scrollWidth > truncation.clientWidth,
                "Expected cedar long branch label to truncate",
              );
              assert.match(truncation.title ?? "", /exponential-backoff/);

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
              assert.ok(scrollResult, "Expected scrollable center and navigator regions");
              assert.ok(scrollResult.centerMax > 0, "Expected center pane to overflow vertically");
              assert.ok(scrollResult.navMax > 0, "Expected navigator pane to overflow vertically");
              assert.ok(
                scrollResult.centerAfter > 0,
                `Expected center pane to scroll, got scrollTop=${scrollResult.centerAfter}`,
              );
              assert.ok(
                scrollResult.navAfter > 0,
                `Expected navigator pane to scroll, got scrollTop=${scrollResult.navAfter}`,
              );
              assert.equal(scrollResult.navAfterCenter, 0);
              assert.equal(scrollResult.centerAfterNav, scrollResult.centerAfter);
            }

            assert.deepEqual(errors, []);
          } finally {
            await context.close();
          }
        }
      },
    );

    await t.test(
      "dark, light, and high-contrast themes render distinctly without errors",
      async () => {
        const backgrounds = new Map();
        for (const theme of ["dark", "light", "high-contrast"]) {
          const { page, context, errors } = await openFixture("workbench/Workbench:Interactive", {
            theme,
          });
          try {
            const info = await page.evaluate(() => ({
              dataTheme: document.documentElement.dataset.theme ?? null,
              bg: getComputedStyle(document.body).backgroundColor,
            }));
            backgrounds.set(theme, info.bg);
            assert.deepEqual(errors, []);
          } finally {
            await context.close();
          }
        }
        assert.equal(new Set(backgrounds.values()).size, 3);
      },
    );

    await t.test(
      "bounded session slot keeps tall chat Send button visible and transcript scrollable",
      async () => {
        const { page, context, errors } = await openFixture(
          "workbench/Workbench:BoundedChatSlotRegression",
          { viewport: { width: 1280, height: 800 } },
        );
        try {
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
          assert.ok(metrics, "Expected bounded slot regression elements");
          assert.ok(
            metrics.slotHeight <= metrics.rootHeight,
            `Expected session slot height (${metrics.slotHeight}) <= root height (${metrics.rootHeight})`,
          );
          assert.ok(
            metrics.sendBottom <= metrics.rootBottom + 1,
            `Expected Send bottom (${metrics.sendBottom}) <= root bottom (${metrics.rootBottom})`,
          );
          assert.ok(
            metrics.transcriptScrollable,
            `Expected transcript to scroll internally (${metrics.transcriptScrollHeight} > ${metrics.transcriptClientHeight})`,
          );
          assert.deepEqual(errors, []);
        } finally {
          await context.close();
        }
      },
    );

    await t.test(
      "maximizing both side panes at 1166px then shrinking to 970px keeps center >= 300px",
      async () => {
        const { page, context, errors } = await openFixture("workbench/Workbench:Interactive", {
          viewport: { width: 1200, height: 800 },
        });
        try {
          // Make fixture frame responsive to viewport width for shrink check.
          await page.evaluate(() => {
            const frame = document.getElementById("component-fixture-frame");
            if (frame) frame.style.width = "100%";
          });
          await page.setViewportSize({ width: 1232, height: 800 });
          await page.waitForTimeout(100);

          const navHandle = page.getByRole("separator", { name: "Resize navigator pane" });
          const inspHandle = page.getByRole("separator", { name: "Resize inspector pane" });
          await navHandle.focus();
          await page.keyboard.press("End");
          await inspHandle.focus();
          await page.keyboard.press("End");

          // Shrink viewport so workbench root inner width is 970 CSS px (64px fixture padding + 2px border).
          await page.setViewportSize({ width: 1036, height: 800 });
          await page.waitForTimeout(150);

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
          assert.ok(metrics, "Expected root and center pane");
          assert.ok(
            metrics.centerWidth >= 300,
            `At rootWidth=${metrics.rootWidth}, expected center >= 300px, got ${metrics.centerWidth}px`,
          );
          assert.ok(
            metrics.rootOverflow <= 0,
            `Expected zero root horizontal overflow, got ${metrics.rootOverflow}px`,
          );
          assert.deepEqual(errors, []);
        } finally {
          await context.close();
        }
      },
    );
  });
});
