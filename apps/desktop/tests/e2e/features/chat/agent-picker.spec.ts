import { expect, test } from "../../../support/fixture-page";

test.describe("agent-picker headless browser verification (AC1-AC5)", () => {
  test("parent can clear and restore a selection without rediscovery on an equivalent host", async ({
    openFixture,
  }) => {
    const { page, assertNoErrors } = await openFixture(
      "features/chat/agent-picker/AgentPicker:Interactive",
    );
    const radio = page.locator("[data-agent-picker-select]").first();
    await radio.click();
    const emitted = page.locator("[data-fixture-emitted-selection]");
    await expect(emitted).toContainText("opencode");
    const original = await emitted.innerText();
    await page.getByRole("button", { name: "Clear choice" }).click();
    await expect(radio).toHaveAttribute("aria-checked", "false");
    await page.getByRole("button", { name: "Restore choice" }).click();
    await expect(radio).toHaveAttribute("aria-checked", "true");
    await page.locator("[data-fixture-hold-windows]").click();
    await expect(page.locator("[data-fixture-release-windows]")).toContainText("(0)");
    await expect(emitted).toHaveText(original);
    await page.locator("[data-agent-picker-refresh]").click();
    await expect(emitted).toHaveText("null");
    await page.locator("[data-fixture-release-windows]").click();
    await expect(emitted).toContainText("opencode");
    const restoredSelection = await emitted.innerText();
    expect(restoredSelection).not.toBe(original);
    assertNoErrors();
  });

  test("Escape cancels external sign-in inside the open popover", async ({ openFixture }) => {
    const { page, assertNoErrors } = await openFixture(
      "features/chat/agent-picker/AgentPicker:Surroundings390",
    );
    await page.locator("[data-agent-picker-trigger]").click();
    await page.locator('[data-agent-picker-sign-in*="codex"]').click();
    await expect(page.locator("[data-agent-picker-login-panel]")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(page.locator('[data-agent-picker-login-panel="cancelled"]')).toBeVisible();
    await expect(page.locator("[data-agent-picker-trigger]")).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    assertNoErrors();
  });

  test("AC1 delayed Windows reply after switching to WSL Ubuntu never contaminates WSL state", async ({
    openFixture,
  }) => {
    const { page, assertNoErrors } = await openFixture(
      "features/chat/agent-picker/AgentPicker:Interactive",
    );
    await page.locator('[data-agent-picker-entry="[\\"claude\\",2]"]').waitFor();

    await page.locator("[data-fixture-hold-windows]").click();
    await page.locator("[data-agent-picker-refresh]").click();
    await expect(page.locator("[data-fixture-release-windows]")).toContainText("(1)");

    await page.locator("[data-agent-picker-host-select]").selectOption('["wsl","Ubuntu"]');
    await page.locator('[data-agent-picker-entry="[\\"codex\\",3]"]').waitFor();
    await expect(page.locator('[data-agent-picker-entry="[\\"codex\\",3]"]')).toContainText(
      "Signed out",
      { useInnerText: true },
    );

    await page.locator("[data-fixture-release-windows]").click();
    await expect(page.locator("[data-agent-picker-panel]")).toHaveAttribute(
      "data-agent-picker-stale-discarded",
      "1",
    );
    await expect(page.locator('[data-agent-picker-entry="[\\"codex\\",3]"]')).toContainText(
      "Signed out",
      { useInnerText: true },
    );
    await expect
      .poll(() => page.locator("[data-fixture-emitted-selection]").innerText())
      .toBe("null");
    assertNoErrors();
  });

  test("AC2 shows all four provider states independently and disables blocked rows", async ({
    openFixture,
  }) => {
    const { page, assertNoErrors } = await openFixture(
      "features/chat/agent-picker/AgentPicker:AllProviderStates720",
    );
    await page.locator('[data-agent-picker-entry="[\\"agy\\",10]"]').waitFor();
    await expect(page.locator('[data-agent-picker-select="[\\"agy\\",10]"]')).toBeEnabled();
    await expect(
      page.locator('[data-agent-picker-select="[\\"opencode\\",11]"]'),
    ).not.toBeEnabled();
    await expect(page.locator('[data-agent-picker-select="[\\"claude\\",12]"]')).not.toBeEnabled();
    await expect(page.locator('[data-agent-picker-select="[\\"codex\\",13]"]')).not.toBeEnabled();
    const panelText = await page.locator("[data-agent-picker-panel]").innerText();
    expect(panelText).toContain("Auth rejected");
    expect(panelText).toContain("Unsupported");
    expect(panelText).toContain("Unavailable");
    assertNoErrors();
  });

  test("AC3 guides external login with cancel, retry, fake terminal, recheck, unverified OpenCode, and no credential inputs", async ({
    openFixture,
  }) => {
    const { page, assertNoErrors } = await openFixture(
      "features/chat/agent-picker/AgentPicker:Interactive",
    );
    await page.locator('[data-agent-picker-sign-in="[\\"codex\\",3]"]').click();
    const loginPanel = page.locator('.security-surface[data-agent-picker-login-panel="pending"]');
    await loginPanel.waitFor();
    await expect
      .poll(() => page.locator("[data-agent-picker-login-command]").innerText())
      .toBe("codex login");
    await expect(loginPanel.locator("input")).toHaveCount(0);
    const panelText = await loginPanel.innerText();
    expect(panelText).not.toContain("SENTINEL");
    expect(panelText).not.toContain("C:\\Users");

    // Escape cancels the pending login handoff without changing status.
    await page.keyboard.press("Escape");
    await page.locator('[data-agent-picker-login-panel="cancelled"]').waitFor();

    // Retry, simulate external terminal login, and recheck.
    await page.locator("[data-agent-picker-login-retry]").click();
    await page.locator("[data-agent-picker-fake-terminal]").click();
    await page.locator("[data-agent-picker-login-recheck]").click();
    await expect(page.locator("[data-agent-picker-login-panel]")).toHaveCount(0);
    await expect(page.locator('[data-agent-picker-entry="[\\"codex\\",3]"]')).toContainText(
      "Signed in",
      { useInnerText: true },
    );
    await expect(page.locator('[data-agent-picker-entry="[\\"codex\\",3]"]')).toContainText(
      "Unverified",
      { useInnerText: true },
    );

    // OpenCode login recheck preserves Unsupported/unverified account state.
    await page.locator('[data-agent-picker-sign-in="[\\"opencode\\",1]"]').click();
    await page.locator('.security-surface[data-agent-picker-login-panel="pending"]').waitFor();
    await expect
      .poll(() => page.locator("[data-agent-picker-login-command]").innerText())
      .toBe("opencode auth login");
    await page.locator("[data-agent-picker-fake-terminal]").click();
    await page.locator("[data-agent-picker-login-recheck]").click();
    await expect(page.locator("[data-agent-picker-login-panel]")).toHaveCount(0);
    const ocText = await page.locator('[data-agent-picker-entry="[\\"opencode\\",1]"]').innerText();
    expect(ocText).toContain("Unsupported");
    expect(ocText).toContain("Unverified");
    assertNoErrors();
  });

  test("AC4 and AC5 keep active session isolated and never substitute a removed model", async ({
    openFixture,
  }) => {
    const { page, assertNoErrors } = await openFixture(
      "features/chat/agent-picker/AgentPicker:Interactive",
    );
    await page.locator('[data-agent-picker-select="[\\"claude\\",2]"]').click();
    await page.locator('[data-agent-picker-effort="high"]').click();
    await expect(page.locator("[data-fixture-emitted-selection]")).toContainText(
      "claude-sonnet-primary",
      { useInnerText: true },
    );

    // Selecting OpenCode shows new-session-only notice while active session is Claude #2.
    await page.locator('[data-agent-picker-select="[\\"opencode\\",1]"]').click();
    await page.locator("[data-agent-picker-new-session-notice]").waitFor();
    await expect(page.locator("[data-agent-picker-new-session-notice]")).toContainText(
      "Applies to new sessions only",
      { useInnerText: true },
    );

    // Re-select Claude #2, pick high effort, then shrink capabilities to remove primary model.
    await page.locator('[data-agent-picker-select="[\\"claude\\",2]"]').click();
    await page.locator('[data-agent-picker-effort="high"]').click();
    await page.locator("[data-fixture-shrink-models]").click();
    await page.locator('[data-slot="field-error"]').waitFor();
    await expect
      .poll(() => page.locator("[data-fixture-emitted-selection]").innerText())
      .toBe("null");
    await expect(page.locator('[data-slot="field-error"]')).toContainText("claude-sonnet-primary", {
      useInnerText: true,
    });
    assertNoErrors();
  });

  test("AC5 supports keyboard popover open, default row focus, arrow + Enter selection, Escape focus return, empty/error states, and zero overflow at 320px/390px/720px", async ({
    openFixture,
  }) => {
    const { page, assertNoErrors } = await openFixture(
      "features/chat/agent-picker/AgentPicker:Surroundings390",
    );
    const trigger = page.locator("[data-agent-picker-trigger]");
    await trigger.focus();
    await page.keyboard.press("Enter");
    await page.locator("[data-agent-picker-panel]").waitFor();

    // Opening the popover places initial focus directly on the first enabled agent radio.
    const initialFocus = await page.evaluate(() =>
      document.activeElement?.getAttribute("data-agent-picker-select"),
    );
    expect(initialFocus).toBe('["opencode",1]');

    await page.keyboard.press("ArrowDown");
    const afterArrow = await page.evaluate(() =>
      document.activeElement?.getAttribute("data-agent-picker-select"),
    );
    expect(afterArrow).toBe('["claude",2]');

    await page.keyboard.press("Enter");
    await expect(trigger).toContainText("Claude Code", { useInnerText: true });

    await page.keyboard.press("Escape");
    await expect(page.locator("[data-agent-picker-panel]")).toHaveCount(0);
    await expect(trigger).toBeFocused();
    assertNoErrors();

    const emptyError = await openFixture(
      "features/chat/agent-picker/AgentPicker:EmptyAndErrorStates390",
      { viewport: { width: 1024, height: 960 } },
    );
    try {
      await emptyError.page.locator("[data-agent-picker-empty]").waitFor();
      await emptyError.page.locator("[data-agent-picker-error]").waitFor();
      await expect(emptyError.page.locator("[data-agent-picker-empty]")).toContainText(
        "No coding agents configured on Windows.",
        { useInnerText: true },
      );
      await expect(emptyError.page.locator("[data-agent-picker-error]")).toContainText(
        "Timed out waiting for agent discovery on this host.",
        { useInnerText: true },
      );
      await expect(emptyError.page.locator("[data-agent-picker-retry]")).toBeVisible();
      emptyError.assertNoErrors();
    } finally {
      await emptyError.context.close();
    }

    for (const fixtureId of [
      "features/chat/agent-picker/AgentPicker:Narrow320",
      "features/chat/agent-picker/AgentPicker:Compact320",
      "features/chat/agent-picker/AgentPicker:Surroundings320",
      "features/chat/agent-picker/AgentPicker:Surroundings390",
      "features/chat/agent-picker/AgentPicker:Surroundings720",
      "features/chat/agent-picker/AgentPicker:EmptyAndErrorStates390",
    ]) {
      const handle = await openFixture(fixtureId, { viewport: { width: 1024, height: 960 } });
      try {
        const overflow = await handle.page.evaluate(() => {
          const frame = document.getElementById("component-fixture-frame");
          return frame ? frame.scrollWidth - frame.clientWidth : 999;
        });
        expect(overflow, `${fixtureId} overflowed by ${overflow}px`).toBeLessThanOrEqual(1);
        handle.assertNoErrors();
      } finally {
        await handle.context.close();
      }
    }
  });
});
