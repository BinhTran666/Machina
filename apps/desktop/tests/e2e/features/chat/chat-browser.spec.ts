import { expect, test } from "../../../support/fixture-page";
import { stepUntil } from "../../../support/chat-stepping";

test.describe("chat browser flows satisfy AC1-AC5 and DoD manual walkthrough", () => {
  test("manual walkthrough on Interactive covers draft isolation, deny, stop + late chunk, known failure + single retry", async ({
    openFixture,
  }) => {
    const { page, assertNoErrors } = await openFixture("features/chat/ChatPane:Interactive");
    const input = page.locator("[data-chat-composer-input]");
    await page.locator("[data-chat-empty-state]").waitFor();
    await input.fill("Draft for oak main session");

    await page.locator('[data-fixture-session="pine / main"]').click();
    expect(await input.inputValue()).toBe("");
    await page.locator("[data-chat-playback-stepped]").click();

    await input.click();
    await page.keyboard.type("Line one");
    await page.keyboard.down("Shift");
    await page.keyboard.press("Enter");
    await page.keyboard.up("Shift");
    await page.keyboard.type("Line two - run tests");
    expect(await input.inputValue()).toBe("Line one\nLine two - run tests");
    await page.keyboard.press("Enter");

    await stepUntil(
      page,
      async () => (await page.locator("[data-chat-permission-prompt]").count()) > 0,
    );
    expect(await page.locator('[data-chat-entry-kind="user_message"]').count()).toBe(2);
    const secCount = await page.locator(".security-surface[data-chat-permission-prompt]").count();
    expect(secCount).toBe(1);

    await page.locator("[data-chat-permission-deny]").click();
    expect(await page.locator("[data-chat-permission-prompt]").count()).toBe(0);
    expect(await page.locator('[data-tool-status="denied"]').count()).toBe(1);
    expect(await page.locator('[data-chat-stop-reason="permission_denied"]').count()).toBe(1);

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
    expect(await page.locator('[data-chat-phase="cancelled"]').count()).toBe(1);
    expect(await page.locator("[data-chat-step-next]").count()).toBe(0);

    await page.locator("[data-chat-inject-late]").click();
    const afterLate = await page
      .locator('[data-chat-entry-kind="assistant_turn"]')
      .last()
      .innerText();
    expect(afterLate.includes("LATE SIMULATED CHUNK")).toBe(false);
    expect(afterLate).toContain("Simulated streaming walkthrough");
    expect(partialBeforeStop).toContain("Simulated streaming walkthrough");
    expect(await page.locator('[data-chat-rejected-events="1"]').count()).toBe(1);

    await page.locator('[data-fixture-session="oak / main"]').click();
    expect(await input.inputValue()).toBe("Draft for oak main session");

    await page.locator("[data-chat-scenario-mode]").selectOption("known_failure");
    await page.locator("[data-chat-send]").click();
    await page.locator("[data-chat-retry-send]").waitFor();
    expect(await input.inputValue()).toBe("Draft for oak main session");
    expect(await page.locator('[data-chat-entry-kind="user_message"]').count()).toBe(0);

    await page.locator("[data-chat-retry-send]").click();
    expect(await input.inputValue()).toBe("");
    await stepUntil(
      page,
      async () => (await page.locator('[data-chat-phase="completed"]').count()) === 1,
    );
    expect(await page.locator('[data-chat-entry-kind="user_message"]').count()).toBe(1);
    assertNoErrors();
  });

  test("permission stays pending across session switch, allows once, and Escape dismisses", async ({
    openFixture,
  }) => {
    const { page, assertNoErrors } = await openFixture("features/chat/ChatPane:Interactive");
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
    expect(await page.locator("[data-chat-permission-prompt]").count()).toBe(0);
    await page.locator('[data-fixture-session="oak / main"]').click();
    expect(await page.locator("[data-chat-permission-prompt]").count()).toBe(1);

    await page.locator("[data-chat-permission-allow]").click();
    expect(await page.locator("[data-chat-permission-prompt]").count()).toBe(0);
    await stepUntil(
      page,
      async () => (await page.locator('[data-chat-phase="completed"]').count()) === 1,
    );
    expect(await page.locator('[data-tool-status="completed"]').count()).toBe(1);
    const receipts = await page.locator("[data-chat-permission-receipt]").innerText();
    expect(receipts).toContain("Allowed once");

    await input.fill("Trigger dismiss");
    await page.keyboard.press("Enter");
    await stepUntil(
      page,
      async () => (await page.locator("[data-chat-permission-prompt]").count()) > 0,
    );
    await page.locator("[data-chat-permission-deny]").focus();
    await page.keyboard.press("Escape");
    expect(await page.locator("[data-chat-permission-prompt]").count()).toBe(0);
    expect(await page.locator('[data-tool-status="dismissed"]').count()).toBe(1);
    assertNoErrors();
  });

  test("uncertain delivery never auto-resends and restores to draft explicitly", async ({
    openFixture,
  }) => {
    const { page, assertNoErrors } = await openFixture("features/chat/ChatPane:Interactive");
    const input = page.locator("[data-chat-composer-input]");
    await page.locator("[data-chat-playback-stepped]").click();
    await page.locator("[data-chat-scenario-mode]").selectOption("uncertain_delivery");
    await input.fill("Ambiguous write request");
    await page.keyboard.press("Enter");
    await page.locator("[data-chat-restore-draft]").waitFor();
    expect(await input.inputValue()).toBe("");
    expect(await page.locator('[data-chat-entry-kind="user_message"]').count()).toBe(0);
    const noticeText = await page.locator('[data-chat-composer] [role="alert"]').innerText();
    expect(noticeText).toContain("not resent automatically");

    await page.locator("[data-chat-restore-draft]").click();
    expect(await input.inputValue()).toBe("Ambiguous write request");
    expect(await page.locator('[data-chat-entry-kind="user_message"]').count()).toBe(0);
    assertNoErrors();
  });

  test("AC1 long code scrolls inside block, follow keeps tail visible, scroll-up preserves position and jumps", async ({
    openFixture,
  }) => {
    const { page, assertNoErrors } = await openFixture("features/chat/ChatPane:Interactive");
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
    expect(
      overflowCheck.paneOverflow,
      `Pane overflowed: ${overflowCheck.paneOverflow}`,
    ).toBeLessThanOrEqual(1);
    expect(
      overflowCheck.codeScrollWidth,
      "Expected long code line to scroll inside code block",
    ).toBeGreaterThan(overflowCheck.codeClientWidth);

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
    expect(
      pinned,
      `Expected viewport pinned to bottom while following, got ${pinned}`,
    ).toBeLessThanOrEqual(40);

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
    expect(afterStreamTop).toBe(preservedTop);

    await page.locator("[data-chat-jump-to-latest]").click();
    const jumpedDist = await page.evaluate(() => {
      const vp = document.querySelector("[data-chat-transcript-viewport]");
      return vp ? vp.scrollHeight - vp.scrollTop - vp.clientHeight : 999;
    });
    expect(
      jumpedDist,
      `Expected Jump to latest to scroll to bottom, got ${jumpedDist}`,
    ).toBeLessThanOrEqual(4);
    expect(await page.locator("[data-chat-jump-to-latest]").count()).toBe(0);
    assertNoErrors();
  });

  test("AC2 blank input, IME Enter, multiline paste, and AC4 raw HTML safety", async ({
    openFixture,
  }) => {
    const { page, assertNoErrors } = await openFixture("features/chat/ChatPane:Interactive");
    const input = page.locator("[data-chat-composer-input]");
    await page.locator("[data-chat-playback-stepped]").click();
    await input.fill("   \n\t  ");
    await page.locator("[data-chat-send]").click();
    await page.locator('[data-slot="field-error"]').waitFor();
    expect(await page.locator('[data-chat-entry-kind="user_message"]').count()).toBe(0);

    await input.fill("テスト");
    const sentDuringIme = await input.evaluate((el) => {
      if (!(el instanceof HTMLTextAreaElement) && !(el instanceof HTMLInputElement)) {
        throw new Error("Expected composer input element");
      }
      el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      el.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
      el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
      return el.value;
    });
    expect(sentDuringIme).toBe("テスト");
    expect(await page.locator('[data-chat-entry-kind="user_message"]').count()).toBe(0);

    const payload =
      'Line A\n<script data-xss="1">window.__xss=1</script><img src=x onerror="window.__xss=2">';
    await input.fill(payload);
    await page.keyboard.press("Enter");
    await page.locator("[data-chat-stop]").waitFor();
    await page.keyboard.press("Enter");
    await page.locator('[data-chat-entry-kind="user_message"]').waitFor();
    expect(await page.locator('[data-chat-entry-kind="user_message"]').count()).toBe(1);
    const xss = await page.evaluate(() => {
      const win: Window & { readonly __xss?: unknown } = window;
      return {
        flag: win.__xss,
        scripts: document.querySelectorAll('script[data-xss="1"]').length,
        imgs: document.querySelectorAll("[data-chat-transcript-viewport] img").length,
      };
    });
    expect(xss.flag).toBeUndefined();
    expect(xss.scripts).toBe(0);
    expect(xss.imgs).toBe(0);
    const userText = await page.locator('[data-chat-entry-kind="user_message"]').innerText();
    expect(userText).toContain('<script data-xss="1">');
    assertNoErrors();
  });

  test("AC5 narrow widths keep Send and Stop unobstructed with zero pane overflow", async ({
    openFixture,
  }) => {
    const fixtureIds = [
      "features/chat/ChatPane:Surroundings320",
      "features/chat/ChatPane:Surroundings390",
      "features/chat/ChatPane:Surroundings720",
      "features/chat/ChatPane:Streaming320",
    ] as const;
    for (const fixtureId of fixtureIds) {
      const { page, context, assertNoErrors } = await openFixture(fixtureId, {
        theme: "dark",
        viewport: { width: 1024, height: 960 },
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
            btnLabel: actionBtn?.getAttribute("aria-label") || actionBtn?.textContent?.trim() || "",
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
        expect(
          metrics.paneOverflow,
          `${fixtureId} overflowed: ${metrics.paneOverflow}`,
        ).toBeLessThanOrEqual(1);
        expect(metrics.overlapsInput, `${fixtureId} action overlaps textarea`).toBe(false);
        expect(metrics.clippedRight, `${fixtureId} action clipped right edge`).toBe(false);
        expect(
          metrics.btnLabel.length,
          `${fixtureId} action missing accessible label`,
        ).toBeGreaterThan(0);
        assertNoErrors();
      } finally {
        await context.close();
      }
    }
  });

  test("DoD #2 TwoPropsDemo mounts ChatDemo with only worktreeId and sessionId", async ({
    openFixture,
  }) => {
    const { page, assertNoErrors } = await openFixture("features/chat/ChatPane:TwoPropsDemo");
    const input = page.locator("[data-chat-composer-input]");
    await input.fill("oak main draft");
    await page.locator('[data-fixture-session="oak / review"]').click();
    await input.fill("oak review draft");
    await page.locator('[data-fixture-session="pine / main"]').click();
    expect(await input.inputValue()).toBe("");
    await input.fill("pine main run tests");
    await page.keyboard.press("Enter");
    await page.locator("[data-chat-permission-deny]").waitFor({ timeout: 5_000 });
    await page.locator("[data-chat-permission-deny]").click();
    expect(await page.locator('[data-tool-status="denied"]').count()).toBe(1);

    await page.locator('[data-fixture-session="oak / main"]').click();
    expect(await input.inputValue()).toBe("oak main draft");
    await page.locator('[data-fixture-session="oak / review"]').click();
    expect(await input.inputValue()).toBe("oak review draft");
    await page.locator('[data-fixture-session="pine / main"]').click();
    expect(await page.locator('[data-tool-status="denied"]').count()).toBe(1);
    assertNoErrors();
  });

  test("code block Copy button toggles to Copied with zero width shift and polite live announcement", async ({
    openFixture,
  }) => {
    const { page, assertNoErrors } = await openFixture(
      "features/chat/FormattedMessageContent:richMarkdownAndLongCode",
    );
    await page.evaluate(() => {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText: () => Promise.resolve() },
      });
    });

    const copyBtn = page.locator("[data-chat-code-copy]").first();
    const status = page.locator("[data-chat-code-copy-status]").first();
    await copyBtn.waitFor();

    const beforeBox = await copyBtn.boundingBox();
    expect(beforeBox).not.toBeNull();
    expect(await status.textContent()).toBe("");

    await copyBtn.click();
    await expect(status).toHaveText("Copied");

    const afterBox = await copyBtn.boundingBox();
    expect(afterBox).not.toBeNull();
    expect(Math.abs((afterBox?.width ?? 0) - (beforeBox?.width ?? 0))).toBeLessThanOrEqual(0.5);
    assertNoErrors();
  });

  test("Button transitions scale over --duration-press and disables press scale/transition under reduced motion", async ({
    openFixture,
  }) => {
    const { page, assertNoErrors } = await openFixture("design-system/primitives/Button:variants");
    const button = page.getByRole("button", { name: "Create worktree" }).first();
    await button.waitFor();

    const normal = await button.evaluate((el) => {
      const style = getComputedStyle(el);
      return {
        properties: style.transitionProperty.split(",").map((p) => p.trim()),
        durations: style.transitionDuration.split(",").map((d) => d.trim()),
      };
    });
    expect(normal.properties).toContain("scale");
    expect(normal.durations).toContain("0.12s");

    await page.emulateMedia({ reducedMotion: "reduce" });
    const box = await button.boundingBox();
    expect(box).not.toBeNull();
    if (!box) throw new Error("Expected button bounding box");

    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    const reducedPressed = await button.evaluate((el) => {
      const style = getComputedStyle(el);
      return {
        transitionProperty: style.transitionProperty,
        transitionDuration: style.transitionDuration,
        scale: style.scale,
      };
    });
    await page.mouse.up();

    expect(reducedPressed.transitionProperty).toBe("none");
    expect(Number.parseFloat(reducedPressed.transitionDuration)).toBeLessThanOrEqual(0.001);
    expect(reducedPressed.scale).toBe("1");
    assertNoErrors();
  });
});
