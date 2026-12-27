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

test("chat browser flows satisfy AC1-AC5 and DoD manual walkthrough", async (t) => {
  const harness = await createHarness();
  t.after(() => harness.close());

  await t.test(
    "manual walkthrough on Interactive covers draft isolation, deny, stop + late chunk, known failure + single retry",
    async () => {
      const { page, context, errors } = await harness.openFixture(
        "features/chat/ChatPane:Interactive",
      );
      try {
        const input = page.locator("[data-chat-composer-input]");
        await page.locator("[data-chat-empty-state]").waitFor();
        await input.fill("Draft for oak main session");

        await page.locator('[data-fixture-session="pine / main"]').click();
        assert.equal(await input.inputValue(), "");
        await page.locator("[data-chat-playback-stepped]").click();

        await input.click();
        await page.keyboard.type("Line one");
        await page.keyboard.down("Shift");
        await page.keyboard.press("Enter");
        await page.keyboard.up("Shift");
        await page.keyboard.type("Line two - run tests");
        assert.equal(await input.inputValue(), "Line one\nLine two - run tests");
        await page.keyboard.press("Enter");

        await stepUntil(
          page,
          async () => (await page.locator("[data-chat-permission-prompt]").count()) > 0,
        );
        assert.equal(await page.locator('[data-chat-entry-kind="user_message"]').count(), 2);
        const secCount = await page
          .locator(".security-surface[data-chat-permission-prompt]")
          .count();
        assert.equal(secCount, 1);

        await page.locator("[data-chat-permission-deny]").click();
        assert.equal(await page.locator("[data-chat-permission-prompt]").count(), 0);
        assert.equal(await page.locator('[data-tool-status="denied"]').count(), 1);
        assert.equal(await page.locator('[data-chat-stop-reason="permission_denied"]').count(), 1);

        await input.fill("Explain the cancellation flow");
        await page.keyboard.press("Enter");
        await page.locator("[data-chat-step-next]").click();
        await page.locator("[data-chat-step-next]").click();
        await page.locator("[data-chat-step-next]").click();

        const partialBeforeStop = await page
          .locator('[data-chat-entry-kind="assistant_turn"]')
          .last()
          .innerText();
        await page.locator("[data-chat-stop]").click();
        assert.equal(await page.locator('[data-chat-phase="cancelled"]').count(), 1);
        assert.equal(await page.locator("[data-chat-step-next]").count(), 0);

        await page.locator("[data-chat-inject-late]").click();
        const afterLate = await page
          .locator('[data-chat-entry-kind="assistant_turn"]')
          .last()
          .innerText();
        assert.equal(afterLate.includes("LATE SIMULATED CHUNK"), false);
        assert.ok(afterLate.includes("Simulated streaming walkthrough"));
        assert.ok(partialBeforeStop.includes("Simulated streaming walkthrough"));
        assert.equal(await page.locator('[data-chat-rejected-events="1"]').count(), 1);

        await page.locator('[data-fixture-session="oak / main"]').click();
        assert.equal(await input.inputValue(), "Draft for oak main session");

        await page.locator("[data-chat-scenario-mode]").selectOption("known_failure");
        await page.locator("[data-chat-send]").click();
        await page.locator("[data-chat-retry-send]").waitFor();
        assert.equal(await input.inputValue(), "Draft for oak main session");
        assert.equal(await page.locator('[data-chat-entry-kind="user_message"]').count(), 0);

        await page.locator("[data-chat-retry-send]").click();
        assert.equal(await input.inputValue(), "");
        await stepUntil(
          page,
          async () => (await page.locator('[data-chat-phase="completed"]').count()) === 1,
        );
        assert.equal(await page.locator('[data-chat-entry-kind="user_message"]').count(), 1);
        assert.deepEqual(errors, []);
      } finally {
        await context.close();
      }
    },
  );

  await t.test(
    "permission stays pending across session switch, allows once, and Escape dismisses",
    async () => {
      const { page, context, errors } = await harness.openFixture(
        "features/chat/ChatPane:Interactive",
      );
      try {
        const input = page.locator("[data-chat-composer-input]");
        await page.locator("[data-chat-playback-stepped]").click();
        await page.locator("[data-chat-scenario-mode]").selectOption("tool_permission");
        await input.fill("Run approval test");
        await page.keyboard.press("Enter");
        await stepUntil(
          page,
          async () => (await page.locator("[data-chat-permission-prompt]").count()) > 0,
        );

        await page.locator('[data-fixture-session="oak / review"]').click();
        assert.equal(await page.locator("[data-chat-permission-prompt]").count(), 0);
        await page.locator('[data-fixture-session="oak / main"]').click();
        assert.equal(await page.locator("[data-chat-permission-prompt]").count(), 1);

        await page.locator("[data-chat-permission-allow]").click();
        assert.equal(await page.locator("[data-chat-permission-prompt]").count(), 0);
        await stepUntil(
          page,
          async () => (await page.locator('[data-chat-phase="completed"]').count()) === 1,
        );
        assert.equal(await page.locator('[data-tool-status="completed"]').count(), 1);
        const receipts = await page.locator("[data-chat-permission-receipt]").innerText();
        assert.ok(receipts.includes("Allowed once"));

        await input.fill("Trigger dismiss");
        await page.keyboard.press("Enter");
        await stepUntil(
          page,
          async () => (await page.locator("[data-chat-permission-prompt]").count()) > 0,
        );
        await page.locator("[data-chat-permission-deny]").focus();
        await page.keyboard.press("Escape");
        assert.equal(await page.locator("[data-chat-permission-prompt]").count(), 0);
        assert.equal(await page.locator('[data-tool-status="dismissed"]').count(), 1);
        assert.deepEqual(errors, []);
      } finally {
        await context.close();
      }
    },
  );

  await t.test(
    "uncertain delivery never auto-resends and restores to draft explicitly",
    async () => {
      const { page, context, errors } = await harness.openFixture(
        "features/chat/ChatPane:Interactive",
      );
      try {
        const input = page.locator("[data-chat-composer-input]");
        await page.locator("[data-chat-playback-stepped]").click();
        await page.locator("[data-chat-scenario-mode]").selectOption("uncertain_delivery");
        await input.fill("Ambiguous write request");
        await page.keyboard.press("Enter");
        await page.locator("[data-chat-restore-draft]").waitFor();
        assert.equal(await input.inputValue(), "");
        assert.equal(await page.locator('[data-chat-entry-kind="user_message"]').count(), 0);
        const noticeText = await page.locator('[data-chat-composer] [role="alert"]').innerText();
        assert.ok(noticeText.includes("not resent automatically"));

        await page.locator("[data-chat-restore-draft]").click();
        assert.equal(await input.inputValue(), "Ambiguous write request");
        assert.equal(await page.locator('[data-chat-entry-kind="user_message"]').count(), 0);
        assert.deepEqual(errors, []);
      } finally {
        await context.close();
      }
    },
  );

  await t.test(
    "AC1 long code scrolls inside block, follow keeps tail visible, scroll-up preserves position and jumps",
    async () => {
      const { page, context, errors } = await harness.openFixture(
        "features/chat/ChatPane:Interactive",
      );
      try {
        await page.locator('[data-fixture-session="oak / review"]').click();
        const overflowCheck = await page.evaluate(() => {
          const pane = document.querySelector("[data-chat-pane]");
          const code = document.querySelector("[data-chat-code-block]");
          return {
            paneOverflow: pane ? pane.scrollWidth - pane.clientWidth : -1,
            codeScrollWidth: code ? code.scrollWidth : 0,
            codeClientWidth: code ? code.clientWidth : 0,
          };
        });
        assert.ok(
          overflowCheck.paneOverflow <= 1,
          `Pane overflowed: ${overflowCheck.paneOverflow}`,
        );
        assert.ok(
          overflowCheck.codeScrollWidth > overflowCheck.codeClientWidth,
          "Expected long code line to scroll inside code block",
        );

        await page.locator("[data-chat-playback-stepped]").click();
        await page.locator("[data-chat-scenario-mode]").selectOption("long_stream");
        await page.locator("[data-chat-composer-input]").fill("Stream a long reply");
        await page.keyboard.press("Enter");
        await page.locator("[data-chat-step-next]").click();
        await page.locator("[data-chat-step-next]").click();

        const pinned = await page.evaluate(() => {
          const vp = document.querySelector("[data-chat-transcript-viewport]");
          return vp ? vp.scrollHeight - vp.scrollTop - vp.clientHeight : 999;
        });
        assert.ok(
          pinned <= 40,
          `Expected viewport pinned to bottom while following, got ${pinned}`,
        );

        const preservedTop = await page.evaluate(() => {
          const vp = document.querySelector("[data-chat-transcript-viewport]");
          if (!vp) return -1;
          vp.scrollTop = 120;
          vp.dispatchEvent(new Event("scroll"));
          return vp.scrollTop;
        });
        await page.locator("[data-chat-jump-to-latest]").waitFor();
        await page.locator("[data-chat-step-next]").click();
        await page.locator("[data-chat-step-next]").click();
        await page.locator("[data-chat-step-next]").click();
        const afterStreamTop = await page.evaluate(
          () => document.querySelector("[data-chat-transcript-viewport]")?.scrollTop ?? -1,
        );
        assert.equal(afterStreamTop, preservedTop);

        await page.locator("[data-chat-jump-to-latest]").click();
        const jumpedDist = await page.evaluate(() => {
          const vp = document.querySelector("[data-chat-transcript-viewport]");
          return vp ? vp.scrollHeight - vp.scrollTop - vp.clientHeight : 999;
        });
        assert.ok(
          jumpedDist <= 4,
          `Expected Jump to latest to scroll to bottom, got ${jumpedDist}`,
        );
        assert.equal(await page.locator("[data-chat-jump-to-latest]").count(), 0);
        assert.deepEqual(errors, []);
      } finally {
        await context.close();
      }
    },
  );

  await t.test("AC2 blank input, IME Enter, multiline paste, and AC4 raw HTML safety", async () => {
    const { page, context, errors } = await harness.openFixture(
      "features/chat/ChatPane:Interactive",
    );
    try {
      const input = page.locator("[data-chat-composer-input]");
      await page.locator("[data-chat-playback-stepped]").click();
      await input.fill("   \n\t  ");
      await page.locator("[data-chat-send]").click();
      await page.locator('[data-slot="field-error"]').waitFor();
      assert.equal(await page.locator('[data-chat-entry-kind="user_message"]').count(), 0);

      await input.fill("テスト");
      const sentDuringIme = await input.evaluate((el) => {
        el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
        el.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
        );
        el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
        return el.value;
      });
      assert.equal(sentDuringIme, "テスト");
      assert.equal(await page.locator('[data-chat-entry-kind="user_message"]').count(), 0);

      const payload =
        'Line A\n<script data-xss="1">window.__xss=1</script><img src=x onerror="window.__xss=2">';
      await input.fill(payload);
      await page.keyboard.press("Enter");
      await page.locator("[data-chat-stop]").waitFor();
      await page.keyboard.press("Enter");
      await page.locator('[data-chat-entry-kind="user_message"]').waitFor();
      assert.equal(await page.locator('[data-chat-entry-kind="user_message"]').count(), 1);
      const xss = await page.evaluate(() => ({
        flag: window.__xss,
        scripts: document.querySelectorAll('script[data-xss="1"]').length,
        imgs: document.querySelectorAll("[data-chat-transcript-viewport] img").length,
      }));
      assert.equal(xss.flag, undefined);
      assert.equal(xss.scripts, 0);
      assert.equal(xss.imgs, 0);
      const userText = await page.locator('[data-chat-entry-kind="user_message"]').innerText();
      assert.ok(userText.includes('<script data-xss="1">'));
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  });

  await t.test(
    "AC5 narrow widths keep Send and Stop unobstructed with zero pane overflow",
    async () => {
      for (const fixtureId of [
        "features/chat/ChatPane:Surroundings320",
        "features/chat/ChatPane:Surroundings390",
        "features/chat/ChatPane:Surroundings720",
        "features/chat/ChatPane:Streaming320",
      ]) {
        const { page, context, errors } = await harness.openFixture(fixtureId, "dark", {
          width: 1024,
          height: 960,
        });
        try {
          const metrics = await page.evaluate(() => {
            const pane = document.querySelector("[data-chat-pane]");
            const input = document.querySelector("[data-chat-composer-input]");
            const actionBtn =
              document.querySelector("[data-chat-send]") ??
              document.querySelector("[data-chat-stop]");
            const paneRect = pane?.getBoundingClientRect();
            const inputRect = input?.getBoundingClientRect();
            const btnRect = actionBtn?.getBoundingClientRect();
            return {
              paneOverflow: pane ? pane.scrollWidth - pane.clientWidth : 999,
              btnLabel:
                actionBtn?.getAttribute("aria-label") || actionBtn?.textContent?.trim() || "",
              overlapsInput:
                inputRect && btnRect
                  ? !(
                      btnRect.top >= inputRect.bottom - 1 ||
                      btnRect.bottom <= inputRect.top + 1 ||
                      btnRect.left >= inputRect.right - 1 ||
                      btnRect.right <= inputRect.left + 1
                    )
                  : true,
              clippedRight: paneRect && btnRect ? btnRect.right > paneRect.right + 1 : true,
            };
          });
          assert.ok(metrics.paneOverflow <= 1, `${fixtureId} overflowed: ${metrics.paneOverflow}`);
          assert.equal(metrics.overlapsInput, false, `${fixtureId} action overlaps textarea`);
          assert.equal(metrics.clippedRight, false, `${fixtureId} action clipped right edge`);
          assert.ok(metrics.btnLabel.length > 0, `${fixtureId} action missing accessible label`);
          assert.deepEqual(errors, []);
        } finally {
          await context.close();
        }
      }
    },
  );

  await t.test(
    "DoD #2 TwoPropsDemo mounts ChatDemo with only worktreeId and sessionId",
    async () => {
      const { page, context, errors } = await harness.openFixture(
        "features/chat/ChatPane:TwoPropsDemo",
      );
      try {
        const input = page.locator("[data-chat-composer-input]");
        await input.fill("oak main draft");
        await page.locator('[data-fixture-session="oak / review"]').click();
        await input.fill("oak review draft");
        await page.locator('[data-fixture-session="pine / main"]').click();
        assert.equal(await input.inputValue(), "");
        await input.fill("pine main run tests");
        await page.keyboard.press("Enter");
        await page.locator("[data-chat-permission-deny]").waitFor({ timeout: 5_000 });
        await page.locator("[data-chat-permission-deny]").click();
        assert.equal(await page.locator('[data-tool-status="denied"]').count(), 1);

        await page.locator('[data-fixture-session="oak / main"]').click();
        assert.equal(await input.inputValue(), "oak main draft");
        await page.locator('[data-fixture-session="oak / review"]').click();
        assert.equal(await input.inputValue(), "oak review draft");
        await page.locator('[data-fixture-session="pine / main"]').click();
        assert.equal(await page.locator('[data-tool-status="denied"]').count(), 1);
        assert.deepEqual(errors, []);
      } finally {
        await context.close();
      }
    },
  );
});
