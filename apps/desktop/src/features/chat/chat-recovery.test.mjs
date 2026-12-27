import assert from "node:assert/strict";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { chromium } from "playwright-core";
import { createServer } from "vite";

const DESKTOP_ROOT = path.resolve("apps/desktop");

async function launchHeadlessBrowser() {
  const override = process.env.MACHINA_FIXTURES_BROWSER;
  const attempts = [
    ...(override ? [{ label: override, options: { executablePath: override } }] : []),
    { label: "playwright chromium-headless-shell", options: {} },
    { label: "installed Chrome", options: { channel: "chrome" } },
    { label: "installed Edge", options: { channel: "msedge" } },
  ];
  const failures = [];
  for (const attempt of attempts) {
    let server;
    try {
      server = await chromium.launchServer({ headless: true, ...attempt.options });
      const browser = await chromium.connect(server.wsEndpoint(), { timeout: 30_000 });
      return { browser, server };
    } catch (error) {
      if (server) await server.close().catch(() => {});
      const message = error instanceof Error ? error.message : String(error);
      failures.push(`${attempt.label}: ${message.split("\n")[0]}`);
    }
  }
  throw new Error(`No headless Chromium found.\n${failures.join("\n")}`);
}

async function createHarness() {
  const vite = await createServer({
    configFile: path.join(DESKTOP_ROOT, "vite.fixtures.config.ts"),
    logLevel: "error",
    server: { host: "127.0.0.1", port: 0, strictPort: false, hmr: false },
  });
  await vite.listen();
  const address = vite.httpServer?.address();
  if (!address || typeof address === "string") {
    await vite.close();
    throw new Error("Fixture Vite server failed to bind TCP port.");
  }
  let launched;
  try {
    launched = await launchHeadlessBrowser();
  } catch (error) {
    await vite.close();
    throw error;
  }
  const baseUrl = `http://127.0.0.1:${address.port}`;
  return {
    async openFixture(id, theme = "dark", viewport = { width: 1280, height: 900 }) {
      const context = await launched.browser.newContext({ viewport });
      const page = await context.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      page.on("console", (message) => {
        if (message.type() === "error") errors.push(message.text());
      });
      await page.goto(`${baseUrl}/fixtures.html?id=${encodeURIComponent(id)}&theme=${theme}`);
      await page.waitForFunction(
        () => ["ready", "error"].includes(document.documentElement.dataset.fixtureState ?? ""),
        undefined,
        { timeout: 30_000 },
      );
      const state = await page.evaluate(() => ({
        status: document.documentElement.dataset.fixtureState,
        error: document.documentElement.dataset.fixtureError,
      }));
      assert.equal(state.status, "ready", `Fixture ${id} failed: ${state.error}`);
      return { page, context, errors };
    },
    async close() {
      await launched.browser.close().catch(() => {});
      await launched.server.close().catch(() => {});
      await vite.close().catch(() => {});
    },
  };
}

async function stepUntil(page, predicate, maxSteps = 25) {
  for (let i = 0; i < maxSteps; i += 1) {
    if (await predicate()) return;
    const stepButton = page.locator("[data-chat-step-next]");
    if (i === 0 && (await stepButton.count()) === 0) {
      await stepButton.waitFor({ state: "visible", timeout: 5_000 }).catch(() => {});
      if (await predicate()) return;
    }
    if ((await stepButton.count()) === 0) break;
    await stepButton.click();
  }
  assert.equal(await predicate(), true, `Predicate was not met within ${maxSteps} steps`);
}

test("chat recovery, host-loss persistence, and embedded presentation regressions", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  await t.test(
    "ChatSessionProvider preserves oak/main, pine/main, and Oak/main drafts across pine host loss unmount",
    async () => {
      const { page, context, errors } = await harness.openFixture(
        "features/chat/ChatSessionProvider:HostLossRecovery",
      );
      try {
        const input = page.locator("[data-chat-composer-input]");
        await page.locator('[data-host-session="oak/main"]').click();
        await input.fill("oak/main unsent draft");

        await page.locator('[data-host-session="Oak/main"]').click();
        assert.equal(await input.inputValue(), "");
        await input.fill("Oak/main case-sensitive draft");

        await page.locator('[data-host-session="pine/main"]').click();
        assert.equal(await input.inputValue(), "");
        await input.fill("pine/main host draft");

        await page.locator("[data-host-simulate-loss]").click();
        assert.equal(await page.locator("[data-chat-pane]").count(), 0);
        await page.locator("[data-host-unavailable]").waitFor();

        // Other sessions remain usable while pine host is unavailable.
        await page.locator('[data-host-session="oak/main"]').click();
        assert.equal(await input.inputValue(), "oak/main unsent draft");

        await page.locator('[data-host-session="pine/main"]').click();
        await page.locator("[data-host-unavailable]").waitFor();
        await page.locator("[data-host-restore]").click();
        await page.locator("[data-chat-pane]").waitFor();
        assert.equal(await input.inputValue(), "pine/main host draft");

        await page.locator('[data-host-session="Oak/main"]').click();
        assert.equal(await input.inputValue(), "Oak/main case-sensitive draft");

        assert.deepEqual(errors, []);
      } finally {
        await context.close();
      }
    },
  );

  await t.test(
    "pine host loss halts active permission turn without silently resuming or granting",
    async () => {
      const { page, context, errors } = await harness.openFixture(
        "features/chat/ChatSessionProvider:HostLossRecovery",
      );
      try {
        const input = page.locator("[data-chat-composer-input]");
        await page.locator('[data-host-session="pine/main"]').click();
        await page.locator("[data-chat-playback-stepped]").click();
        await page.locator("[data-chat-scenario-mode]").selectOption("tool_permission");
        await input.fill("Run permission command before disconnect");
        await page.locator("[data-chat-send]").click();

        await stepUntil(
          page,
          async () => (await page.locator("[data-chat-permission-prompt]").count()) > 0,
        );
        await input.fill("Preserved draft while waiting");

        await page.locator("[data-host-simulate-loss]").click();
        await page.locator("[data-host-unavailable]").waitFor();

        await page.locator("[data-host-restore]").click();
        await page.locator("[data-chat-pane]").waitFor();
        assert.equal(await page.locator('[data-chat-phase="cancelled"]').count(), 1);
        assert.equal(await page.locator("[data-chat-permission-prompt]").count(), 0);
        assert.equal(await page.locator("[data-chat-step-next]").count(), 0);
        assert.equal(await input.inputValue(), "Preserved draft while waiting");

        const receipt = await page.locator("[data-chat-permission-receipt]").innerText();
        assert.ok(receipt.includes("Cancelled"));

        await page.locator("[data-chat-inject-late]").click();
        assert.equal(await page.locator('[data-chat-rejected-events="1"]').count(), 1);
        assert.deepEqual(errors, []);
      } finally {
        await context.close();
      }
    },
  );

  await t.test(
    "background pine host loss invalidates pending pine approval while oak stays visible",
    async () => {
      const { page, context, errors } = await harness.openFixture(
        "features/chat/ChatSessionProvider:HostLossRecovery",
      );
      try {
        const input = page.locator("[data-chat-composer-input]");
        await page.locator('[data-host-session="pine/main"]').click();
        await page.locator("[data-chat-playback-stepped]").click();
        await page.locator("[data-chat-scenario-mode]").selectOption("tool_permission");
        await input.fill("Request for pine");
        await page.locator("[data-chat-send]").click();

        await stepUntil(
          page,
          async () => (await page.locator("[data-chat-permission-prompt]").count()) > 0,
        );
        await input.fill("keep pine draft");

        await page.locator('[data-host-session="oak/main"]').click();
        await input.fill("keep oak draft");

        await page.locator("[data-host-simulate-loss]").click();
        await page.locator("[data-host-restore]").click();

        await page.locator('[data-host-session="pine/main"]').click();
        assert.equal(
          await page.locator("[data-chat-pane]").getAttribute("data-chat-phase"),
          "cancelled",
        );
        assert.equal(await page.locator("[data-chat-permission-prompt]").count(), 0);
        const receipt = await page.locator("[data-chat-permission-receipt]").innerText();
        assert.ok(receipt.includes("Cancelled"));
        assert.equal(await page.locator("[data-chat-step-next]").count(), 0);
        assert.equal(await input.inputValue(), "keep pine draft");
        const userText = await page
          .locator('[data-chat-entry-kind="user_message"]')
          .last()
          .innerText();
        assert.ok(userText.includes("Request for pine"));

        await page.locator("[data-chat-inject-late]").click();
        assert.equal(await page.locator('[data-chat-rejected-events="1"]').count(), 1);

        await page.locator('[data-host-session="oak/main"]').click();
        assert.equal(await input.inputValue(), "keep oak draft");
        assert.deepEqual(errors, []);
      } finally {
        await context.close();
      }
    },
  );

  await t.test(
    "visiting offline pine workspace preserves unrelated healthy oak approval for one explicit decision",
    async () => {
      const { page, context, errors } = await harness.openFixture(
        "features/chat/ChatSessionProvider:HostLossRecovery",
      );
      try {
        const input = page.locator("[data-chat-composer-input]");
        await page.locator('[data-host-session="oak/main"]').click();
        await page.locator("[data-chat-playback-stepped]").click();
        await page.locator("[data-chat-scenario-mode]").selectOption("tool_permission");
        await input.fill("Request for oak");
        await page.locator("[data-chat-send]").click();

        await stepUntil(
          page,
          async () => (await page.locator("[data-chat-permission-prompt]").count()) > 0,
        );
        await input.fill("new oak draft");

        await page.locator("[data-host-simulate-loss]").click();
        await page.locator('[data-host-session="pine/main"]').click();
        await page.locator("[data-host-unavailable]").waitFor();
        assert.equal(await page.locator("[data-chat-pane]").count(), 0);

        await page.locator('[data-host-session="oak/main"]').click();
        await page.locator("[data-chat-pane]").waitFor();
        await page.locator("[data-host-restore]").click();

        assert.equal(
          await page.locator("[data-chat-pane]").getAttribute("data-chat-phase"),
          "waiting_for_permission",
        );
        assert.equal(await page.locator("[data-chat-permission-prompt]").count(), 1);
        assert.equal(await input.inputValue(), "new oak draft");
        const userText = await page
          .locator('[data-chat-entry-kind="user_message"]')
          .last()
          .innerText();
        assert.ok(userText.includes("Request for oak"));

        await page.locator("[data-chat-permission-allow]").click();
        assert.equal(await page.locator("[data-chat-permission-prompt]").count(), 0);
        await stepUntil(
          page,
          async () => (await page.locator('[data-chat-phase="completed"]').count()) === 1,
        );
        const receipt = await page.locator("[data-chat-permission-receipt]").innerText();
        assert.ok(receipt.includes("Allowed once"));
        assert.deepEqual(errors, []);
      } finally {
        await context.close();
      }
    },
  );

  await t.test(
    "uncertain delivery preserves newer draft on Append uncertain text and never auto-resends",
    async () => {
      const { page, context, errors } = await harness.openFixture(
        "features/chat/ChatPane:Interactive",
      );
      try {
        const input = page.locator("[data-chat-composer-input]");
        await page.locator("[data-chat-playback-stepped]").click();
        await page.locator("[data-chat-scenario-mode]").selectOption("uncertain_delivery");
        await input.fill("Original uncertain message");
        await page.locator("[data-chat-send]").click();
        await page.locator("[data-chat-restore-draft]").waitFor();

        await input.fill("Newer unsent note");
        const restoreLabel = await page.locator("[data-chat-restore-draft]").innerText();
        assert.ok(restoreLabel.includes("Append uncertain text"));
        const noticeText = await page
          .locator('[data-chat-notice="uncertain_delivery"]')
          .innerText();
        assert.ok(noticeText.includes("not resent automatically"));
        assert.ok(noticeText.includes("Your newer draft will be preserved."));

        await page.locator("[data-chat-restore-draft]").click();
        const combinedDraft = await input.inputValue();
        assert.ok(combinedDraft.includes("Newer unsent note"));
        assert.ok(combinedDraft.includes("Original uncertain message"));
        assert.equal(await page.locator('[data-chat-entry-kind="user_message"]').count(), 0);
        assert.deepEqual(errors, []);
      } finally {
        await context.close();
      }
    },
  );

  await t.test(
    "known failure retries exact edited draft once and supports explicit original retry",
    async () => {
      const { page, context, errors } = await harness.openFixture(
        "features/chat/ChatPane:Interactive",
      );
      try {
        const input = page.locator("[data-chat-composer-input]");
        await page.locator("[data-chat-playback-stepped]").click();
        await page.locator("[data-chat-scenario-mode]").selectOption("known_failure");
        await input.fill("Initial failed text");
        await page.locator("[data-chat-send]").click();
        await page.locator("[data-chat-retry-send]").waitFor();

        await input.fill("Updated retry prompt");
        assert.match(
          await page.locator("[data-chat-retry-send]").innerText(),
          /Retry edited draft/,
        );
        assert.match(
          await page.locator("[data-chat-retry-original]").innerText(),
          /Retry original instead/,
        );

        await page.locator("[data-chat-retry-send]").click();
        assert.equal(await input.inputValue(), "");
        await stepUntil(
          page,
          async () => (await page.locator('[data-chat-phase="completed"]').count()) === 1,
        );
        const sentMessages = await page
          .locator('[data-chat-entry-kind="user_message"]')
          .allInnerTexts();
        assert.equal(sentMessages.length, 1);
        assert.ok(sentMessages[0].includes("Updated retry prompt"));
        assert.equal(sentMessages[0].includes("Initial failed text"), false);

        // Second sub-flow: explicit original retry preserves newer edited draft
        await page.locator("[data-chat-scenario-mode]").selectOption("known_failure");
        await input.fill("Original failure B");
        await page.locator("[data-chat-send]").click();
        await page.locator("[data-chat-retry-send]").waitFor();
        await input.fill("Keep this edited B");
        await page.locator("[data-chat-retry-original]").click();
        assert.equal(await input.inputValue(), "Keep this edited B");
        await stepUntil(
          page,
          async () => (await page.locator('[data-chat-entry-kind="user_message"]').count()) === 2,
        );
        const messagesAfterOriginal = await page
          .locator('[data-chat-entry-kind="user_message"]')
          .allInnerTexts();
        assert.ok(messagesAfterOriginal[1].includes("Original failure B"));
        assert.equal(messagesAfterOriginal[1].includes("Keep this edited B"), false);
        assert.equal(await input.inputValue(), "Keep this edited B");
        assert.deepEqual(errors, []);
      } finally {
        await context.close();
      }
    },
  );

  await t.test(
    "OrcaPresentation embedded fixtures omit redundant header and stay unclipped across 770/390/320px",
    async () => {
      for (const fixtureId of [
        "features/chat/OrcaPresentation:Center770",
        "features/chat/OrcaPresentation:Center390",
        "features/chat/OrcaPresentation:Center320",
        "features/chat/OrcaPresentation:Center770WithStop",
        "features/chat/OrcaPresentation:Center320WithPermission",
      ]) {
        const { page, context, errors } = await harness.openFixture(fixtureId, "dark", {
          width: 1024,
          height: 960,
        });
        try {
          const metrics = await page.evaluate(() => {
            const pane = document.querySelector("[data-chat-pane]");
            const headerCount = pane ? pane.querySelectorAll(":scope > header").length : -1;
            const summary = pane?.querySelector("[data-chat-phase-summary]")?.textContent ?? "";
            const disclosure =
              pane?.querySelector("[data-chat-simulation-disclosure]")?.textContent?.trim() ?? "";
            const actionBtn =
              pane?.querySelector("[data-chat-send]") ?? pane?.querySelector("[data-chat-stop]");
            const paneRect = pane?.getBoundingClientRect();
            const btnRect = actionBtn?.getBoundingClientRect();
            const permAllow = pane?.querySelector("[data-chat-permission-allow]");
            const permRect = permAllow?.getBoundingClientRect();
            return {
              headerCount,
              summary,
              disclosure,
              paneOverflow: pane ? pane.scrollWidth - pane.clientWidth : 999,
              btnInside:
                paneRect && btnRect
                  ? btnRect.right <= paneRect.right + 1 && btnRect.bottom <= paneRect.bottom + 1
                  : false,
              permInside:
                !permRect || !paneRect
                  ? true
                  : permRect.right <= paneRect.right + 1 && permRect.bottom <= paneRect.bottom + 1,
            };
          });
          assert.equal(metrics.headerCount, 0, `${fixtureId} should omit standalone header`);
          assert.ok(metrics.summary.length > 0, `${fixtureId} missing sr-only phase summary`);
          assert.equal(metrics.disclosure, "Simulated demo", `${fixtureId} missing disclosure`);
          assert.ok(metrics.paneOverflow <= 1, `${fixtureId} overflowed: ${metrics.paneOverflow}`);
          assert.equal(metrics.btnInside, true, `${fixtureId} Send/Stop clipped`);
          assert.equal(metrics.permInside, true, `${fixtureId} permission Allow clipped`);
          assert.deepEqual(errors, []);
        } finally {
          await context.close();
        }
      }
    },
  );
});
