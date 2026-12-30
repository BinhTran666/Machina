import { expect, test } from "../../../../support/fixture-page";

test.describe("transcript live updates, rich/minimal parity, and hostile content safety", () => {
  test("AC1 steps interleaved same-label tool calls with out-of-order completion under the right turn without duplicates", async ({
    openFixture,
  }) => {
    const { page, assertNoErrors } = await openFixture(
      "features/chat/transcript/AgentTranscriptInteractive:interleavedAndStreaming",
    );

    const stepButton = page.locator("[data-fixture-step-interleaved]");
    const turn1 = page.locator('[data-transcript-turn-group="t1"]');
    const turn2 = page.locator('[data-transcript-turn-group="t2"]');

    for (let i = 0; i < 6; i += 1) {
      await stepButton.click();
    }

    const turn1Cards = turn1.locator("[data-transcript-tool-card]");
    await expect(turn1Cards).toHaveCount(2);
    await expect(turn1.locator('[data-transcript-tool-card="tc-1"]')).toHaveAttribute(
      "data-transcript-tool-status",
      "completed",
    );
    await expect(turn1.locator('[data-transcript-tool-card="tc-2"]')).toHaveAttribute(
      "data-transcript-tool-status",
      "completed",
    );

    await turn1.locator('[data-transcript-tool-card="tc-1"] button').first().click();
    await turn1.locator('[data-transcript-tool-card="tc-2"] button').first().click();

    const tc1Out = await turn1
      .locator('[data-transcript-tool-card="tc-1"] [data-transcript-tool-output]')
      .innerText();
    const tc2Out = await turn1
      .locator('[data-transcript-tool-card="tc-2"] [data-transcript-tool-output]')
      .innerText();

    expect(tc1Out).toBe("tc1-part1\ntc1-part2\n");
    expect(tc2Out).toBe("tc2-part1\ntc2-done\n");
    expect(tc2Out.split("tc2-part1").length - 1).toBe(1);

    // Turn 2 tool with the same "Run check" label stays completely isolated.
    await expect(turn2.locator("[data-transcript-tool-card]")).toHaveCount(1);
    await expect(turn2.locator('[data-transcript-tool-card="tc-turn2"]')).toHaveAttribute(
      "data-transcript-tool-status",
      "failed",
    );
    assertNoErrors();
  });

  test("AC2 renders plan, attachments, child work, context, inline diff totals, code, failure, cancellation, unknown update, and minimal fifth peer", async ({
    openFixture,
  }) => {
    const rich = await openFixture("features/chat/transcript/AgentTranscript:richConversation");
    await expect(rich.page.locator("[data-transcript-attachments]")).toContainText("note.txt");
    await expect(rich.page.locator("[data-transcript-plan]")).toContainText("Run parallel checks");
    await expect(rich.page.locator("[data-transcript-child-work]")).toContainText(
      "Verify edge cases",
    );
    await expect(rich.page.locator("[data-transcript-context]")).toContainText("3200 / 16000");
    await expect(rich.page.locator("[data-transcript-diff-totals]")).toContainText(
      "1 file changed",
    );
    await expect(rich.page.locator("[data-transcript-diff-totals]")).toContainText("+2");
    await expect(rich.page.locator("[data-transcript-diff-totals]")).toContainText("-1");
    await expect(rich.page.locator("[data-chat-code-block]")).toContainText("greet");
    await expect(rich.page.locator('[data-diff-line-kind="add"]')).toHaveCount(2);
    await expect(rich.page.locator('[data-diff-line-kind="del"]')).toHaveCount(1);
    rich.assertNoErrors();
    await rich.context.close();

    const denied = await openFixture("features/chat/transcript/AgentTranscript:deniedAndCancelled");
    await expect(denied.page.locator('[data-transcript-receipt-status="deny"]')).toContainText(
      "Denied",
    );
    await expect(
      denied.page.locator('[data-transcript-unknown-update="futureDiagram"]'),
    ).toContainText("Unsupported update: futureDiagram");
    await expect(denied.page.locator('[data-transcript-turn-error="interrupted"]')).toBeVisible();
    await expect(denied.page.locator('[data-turn-status="failed"]')).toHaveCount(1);
    denied.assertNoErrors();
    await denied.context.close();

    const minimal = await openFixture("features/chat/transcript/AgentTranscript:minimalPeer");
    await expect(minimal.page.locator("[data-agent-transcript]")).toContainText(
      "Hello back from minimal peer.",
    );
    await expect(minimal.page.locator("[data-transcript-plan]")).toHaveCount(0);
    await expect(minimal.page.locator("[data-transcript-context]")).toHaveCount(0);
    await expect(minimal.page.locator("[data-transcript-attachments]")).toHaveCount(0);
    await expect(minimal.page.locator("[data-transcript-child-work]")).toHaveCount(0);
    await expect(minimal.page.locator("[data-transcript-pending-dock]")).toHaveCount(0);
    minimal.assertNoErrors();
  });

  test("AC4 blocks malicious links, images, and raw HTML while keeping safe links and subsequent turns visible", async ({
    openFixture,
  }) => {
    const { page, assertNoErrors } = await openFixture(
      "features/chat/transcript/AgentTranscript:hostileContent",
    );

    const safety = await page.evaluate(() => {
      const win: Window & { readonly __xss?: unknown } = window;
      const root = document.querySelector("[data-agent-transcript]");
      const links = Array.from(root?.querySelectorAll("a") ?? []).map((a) => ({
        href: a.getAttribute("href") ?? "",
        rel: a.getAttribute("rel") ?? "",
      }));
      return {
        xss: win.__xss,
        scripts: root?.querySelectorAll("script").length ?? -1,
        imgs: root?.querySelectorAll("img").length ?? -1,
        iframes: root?.querySelectorAll("iframe").length ?? -1,
        links,
      };
    });

    expect(safety.xss).toBeUndefined();
    expect(safety.scripts).toBe(0);
    expect(safety.imgs).toBe(0);
    expect(safety.iframes).toBe(0);
    expect(safety.links).toEqual([
      { href: "https://example.com/docs", rel: "noopener noreferrer" },
    ]);

    await expect(page.locator("[data-transcript-blocked-link]")).toHaveCount(5);
    await expect(page.locator('[data-transcript-turn-group="t2"]')).toContainText(
      "Subsequent clean message remains fully visible.",
    );
    assertNoErrors();
  });
});
