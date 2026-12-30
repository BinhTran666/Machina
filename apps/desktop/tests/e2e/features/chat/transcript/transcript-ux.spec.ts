import { expect, test } from "../../../../support/fixture-page";

test.describe("transcript UX: focus return, selection, scroll, long output, narrow widths, and themes", () => {
  test("AC5 returns focus cleanly after prompt dismissal and host-loss invalidation", async ({
    openFixture,
  }) => {
    const { page, assertNoErrors } = await openFixture(
      "features/chat/transcript/AgentTranscriptInteractive:approvalsAndInvalidation",
    );

    await page.locator("[data-transcript-permission-allow]").focus();
    await page.locator("[data-fixture-host-loss]").click();
    await expect(page.locator("[data-fixture-return-focus]")).toBeFocused();

    // Escape dismiss returns focus to the target instead of document.body.
    await page.locator("[data-fixture-open-permission]").click();
    await page.locator("[data-transcript-permission-deny]").focus();
    await page.keyboard.press("Escape");
    await expect(page.locator("[data-fixture-return-focus]")).toBeFocused();

    // Multi-field input submit also returns focus to the target instead of document.body.
    await page.locator("[data-fixture-open-input]").click();
    await page.locator('[data-transcript-input-choice="Single file"]').check();
    await page.locator('[data-transcript-input-field="target"]').fill("a.ts");
    await page.locator('[data-transcript-input-field="target"]').press("Enter");
    await expect(page.locator("[data-fixture-return-focus]")).toBeFocused();
    assertNoErrors();
  });

  test("AC5 preserves text selection and reader scroll position during streaming with Jump to latest", async ({
    openFixture,
  }) => {
    const { page, assertNoErrors } = await openFixture(
      "features/chat/transcript/AgentTranscriptInteractive:interleavedAndStreaming",
    );

    const append = page.locator("[data-fixture-append-chunk]");
    for (let i = 0; i < 18; i += 1) {
      await append.click();
    }

    const scrollMetrics = await page.evaluate(() => {
      const vp = document.querySelector("[data-transcript-viewport]");
      return {
        dist: vp ? vp.scrollHeight - vp.scrollTop - vp.clientHeight : 999,
        maxScroll: vp ? vp.scrollHeight - vp.clientHeight : 0,
      };
    });
    expect(scrollMetrics.maxScroll).toBeGreaterThan(100);
    expect(scrollMetrics.dist).toBeLessThanOrEqual(40);

    const preservedTop = await page.evaluate(() => {
      const vp = document.querySelector("[data-transcript-viewport]");
      if (!vp) return -1;
      vp.scrollTop = 0;
      vp.dispatchEvent(new Event("scroll"));
      return vp.scrollTop;
    });
    await page.locator("[data-transcript-jump-to-latest]").waitFor();
    await append.click();
    await append.click();
    const afterTop = await page.evaluate(
      () => document.querySelector("[data-transcript-viewport]")?.scrollTop ?? -1,
    );
    expect(afterTop).toBe(preservedTop);

    const selectionBefore = await page.evaluate(() => {
      const target = document.querySelector('[data-transcript-entry-kind="assistant_turn"] p');
      if (!target || !target.firstChild) return null;
      const range = document.createRange();
      range.selectNodeContents(target);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
      const active = sel?.getRangeAt(0);
      if (!sel || !active) return null;
      return {
        text: sel.toString(),
        startOffset: active.startOffset,
        endOffset: active.endOffset,
      };
    });
    expect(selectionBefore?.text.length ?? 0).toBeGreaterThan(5);

    // Appending another chunk without clearing selection keeps text, range, and scrollTop intact.
    await append.click();
    await expect(page.locator('[data-transcript-turn-group="t1"]')).toContainText(
      "Stream chunk 21.",
    );
    const selectionAfter = await page.evaluate(() => {
      const target = document.querySelector('[data-transcript-entry-kind="assistant_turn"] p');
      const sel = window.getSelection();
      const active = sel && sel.rangeCount > 0 ? sel.getRangeAt(0) : null;
      const vp = document.querySelector("[data-transcript-viewport]");
      return {
        text: sel?.toString() ?? "",
        startOffset: active?.startOffset ?? -1,
        endOffset: active?.endOffset ?? -1,
        sameStartNode: Boolean(active && target && active.startContainer === target),
        sameEndNode: Boolean(active && target && active.endContainer === target),
        scrollTop: vp?.scrollTop ?? -1,
      };
    });
    expect(selectionAfter.text).toBe(selectionBefore?.text);
    expect(selectionAfter.startOffset).toBe(selectionBefore?.startOffset);
    expect(selectionAfter.endOffset).toBe(selectionBefore?.endOffset);
    expect(selectionAfter.sameStartNode).toBe(true);
    expect(selectionAfter.sameEndNode).toBe(true);
    expect(selectionAfter.scrollTop).toBe(preservedTop);

    await page.locator("[data-transcript-jump-to-latest]").click();
    await expect(page.locator("[data-transcript-jump-to-latest]")).toHaveCount(0);
    const jumpedDist = await page.evaluate(() => {
      const vp = document.querySelector("[data-transcript-viewport]");
      return vp ? vp.scrollHeight - vp.scrollTop - vp.clientHeight : 999;
    });
    expect(jumpedDist).toBeLessThanOrEqual(4);
    assertNoErrors();
  });

  test("AC5 resets follow state and row expansion when switching sessions in place", async ({
    openFixture,
  }) => {
    const { page, assertNoErrors } = await openFixture(
      "features/chat/transcript/AgentTranscriptInteractive:interleavedAndStreaming",
    );
    await page.locator("[data-fixture-step-interleaved]").click();
    await page.locator('[data-transcript-tool-card="tc-1"] button').first().click();
    await expect(
      page.locator('[data-transcript-tool-card="tc-1"] [data-transcript-tool-output]'),
    ).toBeVisible();

    const append = page.locator("[data-fixture-append-chunk]");
    for (let i = 0; i < 18; i += 1) {
      await append.click();
    }
    await page.evaluate(() => {
      const vp = document.querySelector("[data-transcript-viewport]");
      if (!vp) return;
      vp.scrollTop = 0;
      vp.dispatchEvent(new Event("scroll"));
    });
    await page.locator("[data-transcript-jump-to-latest]").waitFor();

    // Switch in place to equally tall Session B with matching t1/s1 and tc-1 IDs.
    await page.locator("[data-fixture-switch-session]").click();
    await expect(page.locator("[data-transcript-jump-to-latest]")).toHaveCount(0);
    await expect(
      page.locator('[data-transcript-tool-card="tc-1"] [data-transcript-tool-output]'),
    ).toHaveCount(0);

    const distBeforeAppend = await page.evaluate(() => {
      const vp = document.querySelector("[data-transcript-viewport]");
      return vp ? vp.scrollHeight - vp.scrollTop - vp.clientHeight : 999;
    });
    expect(distBeforeAppend).toBeLessThanOrEqual(40);

    await append.click();
    const distAfterAppend = await page.evaluate(() => {
      const vp = document.querySelector("[data-transcript-viewport]");
      return vp ? vp.scrollHeight - vp.scrollTop - vp.clientHeight : 999;
    });
    expect(distAfterAppend).toBeLessThanOrEqual(40);
    assertNoErrors();
  });

  test("AC4 wraps long permission receipt actions inside narrow rows without overlapping badge or target", async ({
    openFixture,
  }) => {
    const { page, assertNoErrors } = await openFixture(
      "features/chat/transcript/TurnMetadataCards:longActionReceipt320",
      { theme: "dark", viewport: { width: 1024, height: 960 } },
    );

    const metrics = await page.evaluate(() => {
      const row = document.querySelector("[data-transcript-receipt]");
      const action = document.querySelector("[data-transcript-receipt-action]");
      const target = document.querySelector("[data-transcript-receipt-target]");
      const badge = document.querySelector("[data-transcript-receipt-badge]");
      const rowRect = row?.getBoundingClientRect();
      const actionRect = action?.getBoundingClientRect();
      const targetRect = target?.getBoundingClientRect();
      const badgeRect = badge?.getBoundingClientRect();
      const overlaps = (a: DOMRect | undefined, b: DOMRect | undefined) =>
        Boolean(
          a &&
          b &&
          a.left < b.right - 0.5 &&
          a.right > b.left + 0.5 &&
          a.top < b.bottom - 0.5 &&
          a.bottom > b.top + 0.5,
        );
      return {
        rowOverflow: row ? row.scrollWidth - row.clientWidth : 999,
        actionHeight: actionRect?.height ?? 0,
        actionInsideRow: Boolean(rowRect && actionRect && actionRect.right <= rowRect.right + 1),
        badgeInsideRow: Boolean(rowRect && badgeRect && badgeRect.right <= rowRect.right + 1),
        targetWidth: targetRect?.width ?? 0,
        actionOverlapsBadge: overlaps(actionRect, badgeRect),
        targetOverlapsBadge: overlaps(targetRect, badgeRect),
      };
    });

    expect(metrics.rowOverflow).toBeLessThanOrEqual(1);
    expect(metrics.actionHeight).toBeGreaterThan(20);
    expect(metrics.actionInsideRow).toBe(true);
    expect(metrics.badgeInsideRow).toBe(true);
    expect(metrics.targetWidth).toBeGreaterThan(20);
    expect(metrics.actionOverlapsBadge).toBe(false);
    expect(metrics.targetOverlapsBadge).toBe(false);
    assertNoErrors();
  });

  test("AC5 keeps long output readable inside bounded viewports and expands on toggle", async ({
    openFixture,
  }) => {
    const { page, assertNoErrors } = await openFixture(
      "features/chat/transcript/LiveToolCard:expandedLongOutput",
    );

    const metrics = await page.evaluate(() => {
      const pre = document.querySelector("[data-transcript-tool-output]");
      const card = document.querySelector("[data-transcript-tool-card]");
      return {
        cardOverflow: card ? card.scrollWidth - card.clientWidth : 999,
        preScrollW: pre ? pre.scrollWidth : 0,
        preClientW: pre ? pre.clientWidth : 0,
        collapsedHeight: pre ? pre.getBoundingClientRect().height : 0,
      };
    });
    expect(metrics.cardOverflow).toBeLessThanOrEqual(1);
    expect(metrics.preScrollW).toBeGreaterThan(metrics.preClientW);

    await page.locator("[data-transcript-output-expand]").click();
    const expandedHeight = await page.evaluate(() => {
      const pre = document.querySelector("[data-transcript-tool-output]");
      return pre ? pre.getBoundingClientRect().height : 0;
    });
    expect(expandedHeight).toBeGreaterThan(metrics.collapsedHeight);
    assertNoErrors();
  });

  test("AC5 keeps narrow 320px panes free of horizontal overflow and unclipped", async ({
    openFixture,
  }) => {
    const fixtures = [
      "features/chat/transcript/AgentTranscript:narrow320Compact",
      "features/chat/transcript/LivePermissionCard:narrow320",
      "features/chat/transcript/LiveInputCard:narrow320",
      "features/chat/transcript/LiveToolCard:narrow320Compact",
    ] as const;

    for (const fixtureId of fixtures) {
      const { page, context, assertNoErrors } = await openFixture(fixtureId, {
        theme: "dark",
        viewport: { width: 1024, height: 960 },
      });
      try {
        const overflow = await page.evaluate(() => {
          const frame = document.getElementById("component-fixture-frame");
          return frame ? frame.scrollWidth - frame.clientWidth : 999;
        });
        expect(overflow, `${fixtureId} overflowed by ${overflow}px`).toBeLessThanOrEqual(1);
        assertNoErrors();
      } finally {
        await context.close();
      }
    }
  });

  test("AC5 renders transcript, diff, and approval cards cleanly across dark, light, and high-contrast themes", async ({
    openFixture,
  }) => {
    const fixtureIds = [
      "features/chat/transcript/AgentTranscript:richConversation",
      "features/chat/transcript/LivePermissionCard:pendingApproval",
    ] as const;

    for (const fixtureId of fixtureIds) {
      const dark = await openFixture(fixtureId, { theme: "dark" });
      const darkBg = await dark.page.evaluate(
        () => getComputedStyle(document.body).backgroundColor,
      );
      dark.assertNoErrors();
      await dark.context.close();

      const light = await openFixture(fixtureId, { theme: "light" });
      const lightBg = await light.page.evaluate(
        () => getComputedStyle(document.body).backgroundColor,
      );
      light.assertNoErrors();
      await light.context.close();

      const contrast = await openFixture(fixtureId, { theme: "high-contrast" });
      contrast.assertNoErrors();
      await contrast.context.close();

      expect(lightBg).not.toBe(darkBg);
    }
  });
});
