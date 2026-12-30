import { expect, test } from "../../../../support/fixture-page";

test.describe("transcript approvals, multi-field input, SecuritySurface, and invalidation", () => {
  test("AC3 permission and input prompts resist parent decoy themes via SecuritySurface", async ({
    openFixture,
  }) => {
    for (const fixtureId of [
      "features/chat/transcript/LivePermissionCard:resistsThemeOverride",
      "features/chat/transcript/LiveInputCard:resistsThemeOverride",
    ] as const) {
      const { page, context, assertNoErrors } = await openFixture(fixtureId, { theme: "dark" });
      try {
        const colors = await page.evaluate(() => {
          const decoy = document.querySelector(".rounded-sm.bg-surface");
          const protectedCard = document.querySelector(".security-surface");
          return {
            hasProtected: protectedCard !== null,
            decoyBg: decoy ? getComputedStyle(decoy).backgroundColor : "",
            protectedBg: protectedCard ? getComputedStyle(protectedCard).backgroundColor : "",
            decoyFg: decoy ? getComputedStyle(decoy).color : "",
            protectedFg: protectedCard ? getComputedStyle(protectedCard).color : "",
          };
        });
        expect(colors.hasProtected, `${fixtureId} missing SecuritySurface`).toBe(true);
        expect(colors.protectedBg).not.toBe(colors.decoyBg);
        expect(colors.protectedFg).not.toBe(colors.decoyFg);
        assertNoErrors();
      } finally {
        await context.close();
      }
    }
  });

  test("AC3 shows requesting context, action, target, supports allowOnce/deny/Escape, and emits exact request once", async ({
    openFixture,
  }) => {
    const { page, assertNoErrors } = await openFixture(
      "features/chat/transcript/AgentTranscriptInteractive:approvalsAndInvalidation",
    );

    const prompt = page.locator(".security-surface[data-transcript-permission-prompt]");
    await expect(prompt).toContainText("WSL (Ubuntu)");
    await expect(prompt).toContainText("Oak/a");
    await expect(prompt).toContainText("sample profile #7");
    await expect(prompt).toContainText("r-perm-1");
    await expect(prompt).toContainText("Edit workspace file");
    await expect(prompt).toContainText("apps/desktop/src/features/chat/transcript/note.txt");

    // Double-click Allow once emits exactly one reply.
    const allowBtn = page.locator("[data-transcript-permission-allow]");
    await allowBtn.dblclick();
    await expect(page.locator("[data-fixture-reply-count]")).toHaveText("Replies: 1");
    const firstReplies = JSON.parse(await page.locator("[data-fixture-replies]").innerText());
    expect(firstReplies).toHaveLength(1);
    expect(firstReplies[0].scope.attemptId).toBe("a1");
    expect(firstReplies[0].command).toEqual({
      kind: "permission",
      turn: { turnId: "t1", submissionId: "s1" },
      requestId: "r-perm-1",
      decision: "allowOnce",
    });

    // Attempt replacement a1 -> a2 emits reply scoped strictly to a2.
    await page.locator("[data-fixture-replace-attempt]").click();
    await page.locator("[data-transcript-permission-deny]").click();
    await expect(page.locator("[data-fixture-reply-count]")).toHaveText("Replies: 2");
    const secondReplies = JSON.parse(await page.locator("[data-fixture-replies]").innerText());
    expect(secondReplies[1].scope.attemptId).toBe("a2");
    expect(secondReplies[1].command.decision).toBe("deny");

    // Escape dismisses when focused inside prompt.
    await page.locator("[data-fixture-open-permission]").click();
    await page.locator("[data-transcript-permission-deny]").focus();
    await page.keyboard.press("Escape");
    await expect(page.locator("[data-fixture-reply-count]")).toHaveText("Replies: 3");
    const thirdReplies = JSON.parse(await page.locator("[data-fixture-replies]").innerText());
    expect(thirdReplies[2].command.decision).toBe("dismiss");
    assertNoErrors();
  });

  test("AC3 multi-field input validates via keyboard navigation and emits exact answer once", async ({
    openFixture,
  }) => {
    const { page, assertNoErrors } = await openFixture(
      "features/chat/transcript/AgentTranscriptInteractive:multiFieldInputAndFocus",
    );

    const scopeGroup = page.getByRole("radiogroup", { name: /Scope/ });
    await expect(scopeGroup).toHaveAttribute("aria-required", "true");
    await expect(page.locator('[data-transcript-input-choice="Single file"]')).toHaveAttribute(
      "required",
      "",
    );
    await expect(page.locator('[data-transcript-input-field="target"]')).toHaveAttribute(
      "required",
      "",
    );
    await expect(page.locator('[data-transcript-input-field="target"]')).toHaveAttribute(
      "aria-required",
      "true",
    );
    await expect(page.locator('[data-transcript-input-field="reason"]')).not.toHaveAttribute(
      "required",
    );
    await expect(page.locator('[data-transcript-input-field="reason"]')).not.toHaveAttribute(
      "aria-required",
    );

    const submit = page.locator("[data-transcript-input-submit]");
    await submit.click();
    await expect(page.locator('[data-slot="field-error"]')).toHaveCount(2);
    await expect(page.locator("[data-fixture-reply-count]")).toHaveText("Replies: 0");

    // First invalid field receives focus.
    const focusedType = await page.evaluate(() => document.activeElement?.getAttribute("type"));
    expect(focusedType).toBe("radio");

    // Keyboard select choice, tab to target, fill, and submit twice rapidly.
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Space");
    await page.locator('[data-transcript-input-field="target"]').fill("note.txt");
    await page.locator('[data-transcript-input-field="reason"]').fill("keep minimal");
    await submit.dblclick();

    await expect(page.locator("[data-fixture-reply-count]")).toHaveText("Replies: 1");
    const replies = JSON.parse(await page.locator("[data-fixture-replies]").innerText());
    expect(replies).toHaveLength(1);
    expect(replies[0].command).toEqual({
      kind: "input",
      turn: { turnId: "t2", submissionId: "s2" },
      requestId: "r-input-1",
      answer: "Scope: Entire feature\nTarget path: note.txt\nReason (optional): keep minimal",
    });
    assertNoErrors();
  });

  test("AC4 invalidates pending controls on host loss and expiry, and keeps restored receipts non-actionable", async ({
    openFixture,
  }) => {
    const { page, assertNoErrors } = await openFixture(
      "features/chat/transcript/AgentTranscriptInteractive:approvalsAndInvalidation",
    );

    await page.locator("[data-fixture-host-loss]").click();
    await expect(page.locator("[data-transcript-pending-invalidated]")).toBeVisible();
    await expect(page.locator("[data-transcript-permission-allow]")).toHaveCount(0);
    await expect(page.locator("[data-transcript-session-error]")).toBeVisible();

    await page.locator("[data-fixture-open-permission]").click();
    await expect(page.locator("[data-transcript-permission-allow]")).toBeEnabled();
    await page.locator("[data-fixture-expire]").click();
    await expect(page.locator("[data-transcript-pending-dock]")).toHaveCount(0);

    await page.locator("[data-fixture-load-restored]").click();
    const receipts = page.locator("[data-transcript-receipt]");
    await expect(receipts).toHaveCount(2);
    await expect(page.locator("[data-transcript-receipt] button")).toHaveCount(0);
    await expect(page.locator("[data-transcript-receipt] input")).toHaveCount(0);
    await expect(page.locator("[data-transcript-pending-dock]")).toHaveCount(0);
    await expect(page.locator("[data-fixture-reply-count]")).toHaveText("Replies: 0");
    assertNoErrors();
  });
});
