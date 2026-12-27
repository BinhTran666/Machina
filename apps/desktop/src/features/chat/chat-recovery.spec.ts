import { expect, test } from "../../test-support/fixture-page";
import { stepUntil } from "./chat-stepping.spec-support";

test.describe("chat recovery, host-loss persistence, and embedded presentation regressions", () => {
  test("ChatSessionProvider preserves oak/main, pine/main, and Oak/main drafts across pine host loss unmount", async ({
    openFixture,
  }) => {
    const { page, assertNoErrors } = await openFixture(
      "features/chat/ChatSessionProvider:HostLossRecovery",
    );
    const input = page.locator("[data-chat-composer-input]");
    await page.locator('[data-host-session="oak/main"]').click();
    await input.fill("oak/main unsent draft");

    await page.locator('[data-host-session="Oak/main"]').click();
    expect(await input.inputValue()).toBe("");
    await input.fill("Oak/main case-sensitive draft");

    await page.locator('[data-host-session="pine/main"]').click();
    expect(await input.inputValue()).toBe("");
    await input.fill("pine/main host draft");

    await page.locator("[data-host-simulate-loss]").click();
    expect(await page.locator("[data-chat-pane]").count()).toBe(0);
    await page.locator("[data-host-unavailable]").waitFor();

    // Other sessions remain usable while pine host is unavailable.
    await page.locator('[data-host-session="oak/main"]').click();
    expect(await input.inputValue()).toBe("oak/main unsent draft");

    await page.locator('[data-host-session="pine/main"]').click();
    await page.locator("[data-host-unavailable]").waitFor();
    await page.locator("[data-host-restore]").click();
    await page.locator("[data-chat-pane]").waitFor();
    expect(await input.inputValue()).toBe("pine/main host draft");

    await page.locator('[data-host-session="Oak/main"]').click();
    expect(await input.inputValue()).toBe("Oak/main case-sensitive draft");
    assertNoErrors();
  });

  test("pine host loss halts active permission turn without silently resuming or granting", async ({
    openFixture,
  }) => {
    const { page, assertNoErrors } = await openFixture(
      "features/chat/ChatSessionProvider:HostLossRecovery",
    );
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
    expect(await page.locator('[data-chat-phase="cancelled"]').count()).toBe(1);
    expect(await page.locator("[data-chat-permission-prompt]").count()).toBe(0);
    expect(await page.locator("[data-chat-step-next]").count()).toBe(0);
    expect(await input.inputValue()).toBe("Preserved draft while waiting");

    const receipt = await page.locator("[data-chat-permission-receipt]").innerText();
    expect(receipt).toContain("Cancelled");

    await page.locator("[data-chat-inject-late]").click();
    expect(await page.locator('[data-chat-rejected-events="1"]').count()).toBe(1);
    assertNoErrors();
  });

  test("background pine host loss invalidates pending pine approval while oak stays visible", async ({
    openFixture,
  }) => {
    const { page, assertNoErrors } = await openFixture(
      "features/chat/ChatSessionProvider:HostLossRecovery",
    );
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
    expect(await page.locator("[data-chat-pane]").getAttribute("data-chat-phase")).toBe(
      "cancelled",
    );
    expect(await page.locator("[data-chat-permission-prompt]").count()).toBe(0);
    const receipt = await page.locator("[data-chat-permission-receipt]").innerText();
    expect(receipt).toContain("Cancelled");
    expect(await page.locator("[data-chat-step-next]").count()).toBe(0);
    expect(await input.inputValue()).toBe("keep pine draft");
    const userText = await page.locator('[data-chat-entry-kind="user_message"]').last().innerText();
    expect(userText).toContain("Request for pine");

    await page.locator("[data-chat-inject-late]").click();
    expect(await page.locator('[data-chat-rejected-events="1"]').count()).toBe(1);

    await page.locator('[data-host-session="oak/main"]').click();
    expect(await input.inputValue()).toBe("keep oak draft");
    assertNoErrors();
  });

  test("visiting offline pine workspace preserves unrelated healthy oak approval for one explicit decision", async ({
    openFixture,
  }) => {
    const { page, assertNoErrors } = await openFixture(
      "features/chat/ChatSessionProvider:HostLossRecovery",
    );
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
    expect(await page.locator("[data-chat-pane]").count()).toBe(0);

    await page.locator('[data-host-session="oak/main"]').click();
    await page.locator("[data-chat-pane]").waitFor();
    await page.locator("[data-host-restore]").click();

    expect(await page.locator("[data-chat-pane]").getAttribute("data-chat-phase")).toBe(
      "waiting_for_permission",
    );
    expect(await page.locator("[data-chat-permission-prompt]").count()).toBe(1);
    expect(await input.inputValue()).toBe("new oak draft");
    const userText = await page.locator('[data-chat-entry-kind="user_message"]').last().innerText();
    expect(userText).toContain("Request for oak");

    await page.locator("[data-chat-permission-allow]").click();
    expect(await page.locator("[data-chat-permission-prompt]").count()).toBe(0);
    await stepUntil(
      page,
      async () => (await page.locator('[data-chat-phase="completed"]').count()) === 1,
    );
    const receipt = await page.locator("[data-chat-permission-receipt]").innerText();
    expect(receipt).toContain("Allowed once");
    assertNoErrors();
  });

  test("uncertain delivery preserves newer draft on Append uncertain text and never auto-resends", async ({
    openFixture,
  }) => {
    const { page, assertNoErrors } = await openFixture("features/chat/ChatPane:Interactive");
    const input = page.locator("[data-chat-composer-input]");
    await page.locator("[data-chat-playback-stepped]").click();
    await page.locator("[data-chat-scenario-mode]").selectOption("uncertain_delivery");
    await input.fill("Original uncertain message");
    await page.locator("[data-chat-send]").click();
    await page.locator("[data-chat-restore-draft]").waitFor();

    await input.fill("Newer unsent note");
    const restoreLabel = await page.locator("[data-chat-restore-draft]").innerText();
    expect(restoreLabel).toContain("Append uncertain text");
    const noticeText = await page.locator('[data-chat-notice="uncertain_delivery"]').innerText();
    expect(noticeText).toContain("not resent automatically");
    expect(noticeText).toContain("Your newer draft will be preserved.");

    await page.locator("[data-chat-restore-draft]").click();
    const combinedDraft = await input.inputValue();
    expect(combinedDraft).toContain("Newer unsent note");
    expect(combinedDraft).toContain("Original uncertain message");
    expect(await page.locator('[data-chat-entry-kind="user_message"]').count()).toBe(0);
    assertNoErrors();
  });

  test("known failure retries exact edited draft once and supports explicit original retry", async ({
    openFixture,
  }) => {
    const { page, assertNoErrors } = await openFixture("features/chat/ChatPane:Interactive");
    const input = page.locator("[data-chat-composer-input]");
    await page.locator("[data-chat-playback-stepped]").click();
    await page.locator("[data-chat-scenario-mode]").selectOption("known_failure");
    await input.fill("Initial failed text");
    await page.locator("[data-chat-send]").click();
    await page.locator("[data-chat-retry-send]").waitFor();

    await input.fill("Updated retry prompt");
    expect(await page.locator("[data-chat-retry-send]").innerText()).toMatch(/Retry edited draft/);
    expect(await page.locator("[data-chat-retry-original]").innerText()).toMatch(
      /Retry original instead/,
    );

    await page.locator("[data-chat-retry-send]").click();
    expect(await input.inputValue()).toBe("");
    await stepUntil(
      page,
      async () => (await page.locator('[data-chat-phase="completed"]').count()) === 1,
    );
    const sentMessages = await page
      .locator('[data-chat-entry-kind="user_message"]')
      .allInnerTexts();
    expect(sentMessages).toHaveLength(1);
    const firstSent = sentMessages[0];
    if (firstSent === undefined) {
      throw new Error("Expected first sent message");
    }
    expect(firstSent).toContain("Updated retry prompt");
    expect(firstSent.includes("Initial failed text")).toBe(false);

    // Second sub-flow: explicit original retry preserves newer edited draft
    await page.locator("[data-chat-scenario-mode]").selectOption("known_failure");
    await input.fill("Original failure B");
    await page.locator("[data-chat-send]").click();
    await page.locator("[data-chat-retry-send]").waitFor();
    await input.fill("Keep this edited B");
    await page.locator("[data-chat-retry-original]").click();
    expect(await input.inputValue()).toBe("Keep this edited B");
    await stepUntil(
      page,
      async () => (await page.locator('[data-chat-entry-kind="user_message"]').count()) === 2,
    );
    const messagesAfterOriginal = await page
      .locator('[data-chat-entry-kind="user_message"]')
      .allInnerTexts();
    const secondSent = messagesAfterOriginal[1];
    if (secondSent === undefined) {
      throw new Error("Expected second sent message");
    }
    expect(secondSent).toContain("Original failure B");
    expect(secondSent.includes("Keep this edited B")).toBe(false);
    expect(await input.inputValue()).toBe("Keep this edited B");
    assertNoErrors();
  });

  test("OrcaPresentation embedded fixtures omit redundant header and stay unclipped across 770/390/320px", async ({
    openFixture,
  }) => {
    const fixtureIds = [
      "features/chat/OrcaPresentation:Center770",
      "features/chat/OrcaPresentation:Center390",
      "features/chat/OrcaPresentation:Center320",
      "features/chat/OrcaPresentation:Center770WithStop",
      "features/chat/OrcaPresentation:Center320WithPermission",
    ] as const;
    for (const fixtureId of fixtureIds) {
      const { page, context, assertNoErrors } = await openFixture(fixtureId, {
        theme: "dark",
        viewport: { width: 1024, height: 960 },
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
        expect(metrics.headerCount, `${fixtureId} should omit standalone header`).toBe(0);
        expect(
          metrics.summary.length,
          `${fixtureId} missing sr-only phase summary`,
        ).toBeGreaterThan(0);
        expect(metrics.disclosure, `${fixtureId} missing disclosure`).toBe("Simulated demo");
        expect(
          metrics.paneOverflow,
          `${fixtureId} overflowed: ${metrics.paneOverflow}`,
        ).toBeLessThanOrEqual(1);
        expect(metrics.btnInside, `${fixtureId} Send/Stop clipped`).toBe(true);
        expect(metrics.permInside, `${fixtureId} permission Allow clipped`).toBe(true);
        assertNoErrors();
      } finally {
        await context.close();
      }
    }
  });
});
