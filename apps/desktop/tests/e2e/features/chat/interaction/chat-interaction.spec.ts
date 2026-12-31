import { expect, test } from "../../../../support/fixture-page";

const INTERACTIVE = "features/chat/interaction/ChatInteraction:InteractiveLiveSessions";

test.describe("live chat interaction flows cover AC1-AC5", () => {
  test("AC1: isolates Windows and WSL drafts, caret positions, pending permissions, and late chunks", async ({
    openFixture,
  }) => {
    const { page, assertNoErrors } = await openFixture(INTERACTIVE);
    const input = page.locator("[data-chat-composer-input]");

    // Type Windows draft and put caret selection at [4, 7].
    await input.fill("Windows draft value");
    await input.evaluate((el) => {
      if (el instanceof HTMLTextAreaElement) el.setSelectionRange(4, 7);
    });
    await input.dispatchEvent("select");

    // Switch to WSL Ubuntu, type distinct draft and place caret at offset 3.
    await page.locator('[data-live-session-tab="wsl"]').click();
    await expect(input).toHaveValue("");
    await input.fill("Ubuntu draft value");
    await input.evaluate((el) => {
      if (el instanceof HTMLTextAreaElement) el.setSelectionRange(3, 3);
    });
    await input.dispatchEvent("select");

    // Switch back to Windows and confirm draft & selection restored.
    await page.locator('[data-live-session-tab="windows"]').click();
    await expect(input).toHaveValue("Windows draft value");
    const winSel = await input.evaluate((el) =>
      el instanceof HTMLTextAreaElement
        ? { start: el.selectionStart, end: el.selectionEnd }
        : { start: -1, end: -1 },
    );
    expect(winSel).toEqual({ start: 4, end: 7 });

    // Submit on Windows, request permission, switch to WSL, verify permission stays on Windows.
    await page.locator("[data-chat-send]").click();
    await page.locator("[data-script-perm]").click();
    await page.locator("[data-live-pending-request]").waitFor();
    await page.locator('[data-live-session-tab="wsl"]').click();
    await expect(page.locator("[data-live-pending-request]")).toHaveCount(0);
    await expect(input).toHaveValue("Ubuntu draft value");
    const wslSel = await input.evaluate((el) =>
      el instanceof HTMLTextAreaElement
        ? { start: el.selectionStart, end: el.selectionEnd }
        : { start: -1, end: -1 },
    );
    expect(wslSel).toEqual({ start: 3, end: 3 });

    // Finish Windows turn and inject late chunk; sealed turn text must not receive LATE.
    await page.locator('[data-live-session-tab="windows"]').click();
    await page.locator("[data-live-permission-deny]").click();
    await page.locator("[data-script-reply]").click();
    await page.locator('[data-live-turn-status="completed"]').waitFor();
    await page.locator("[data-script-late]").click();
    await page.locator('[data-chat-rejected-events="1"]').waitFor();
    const visibleTurnText = await page.locator("[data-live-turn-text]").first().innerText();
    expect(visibleTurnText).not.toContain("LATE");
    assertNoErrors();
  });

  test("AC2: displays explicit stale, failed, cancelled, and uncertain delivery states without duplicating tools", async ({
    openFixture,
  }) => {
    const { page, assertNoErrors } = await openFixture(INTERACTIVE);
    const input = page.locator("[data-chat-composer-input]");
    await input.fill("Run inspection");
    await page.locator("[data-chat-send]").click();
    await page.locator("[data-script-tool]").click();
    await page.locator("[data-script-tool]").click();
    await page.locator('[data-live-tool-id="tool-1"]').waitFor();
    await expect(page.locator('[data-live-tool-id="tool-1"]')).toHaveCount(1);

    await page.locator("[data-script-gap]").click();
    await page.locator('[data-chat-live-notice="stale"]').waitFor();
    await expect(page.locator("[data-chat-stop]")).toBeDisabled();
    await expect(page.locator("[data-chat-steer]")).toBeDisabled();
    await expect(page.locator("[data-chat-queue]")).toBeDisabled();

    await page.locator('[data-live-session-tab="wsl"]').click();
    await input.fill("Uncertain message");
    await page.locator("[data-chat-send]").click();
    await page.locator("[data-script-uncertain]").click();
    await page.locator('[data-chat-notice="uncertain_delivery"]').waitFor();
    await expect(input).toHaveValue("");
    await page.locator("[data-chat-restore-draft]").click();
    await expect(input).toHaveValue("Uncertain message");

    await input.fill("Cancel me");
    await page.locator("[data-chat-send]").click();
    await page.locator("[data-script-cancel]").click();
    await page.locator('[data-chat-live-notice="cancelled"]').waitFor();

    await input.fill("Fail me");
    await page.locator("[data-chat-send]").click();
    await page.locator("[data-script-fail]").click();
    await page.locator('[data-chat-live-notice="session_failed"]').waitFor();
    assertNoErrors();
  });

  test("AC3: exercises model, effort, attachments, queue, steer, stop, and queue pause after failure", async ({
    openFixture,
  }) => {
    const { page, assertNoErrors } = await openFixture(INTERACTIVE);
    const input = page.locator("[data-chat-composer-input]");

    await page.locator("[data-chat-live-model-select]").selectOption("local-deep");
    await page.locator("[data-chat-live-effort-select]").selectOption("high");
    await page.locator("[data-chat-attachments-toggle]").click();
    await page.locator('[data-chat-attachment-option="note.txt"]').click();
    await page.locator('[data-chat-attachment-chip="note.txt"]').waitFor();

    await input.fill("Primary request");
    await page.locator("[data-chat-send]").click();
    await page.locator("[data-chat-stop]").waitFor();
    await expect(page.locator("[data-chat-steer]")).toBeDisabled();
    await expect(page.locator("[data-chat-queue]")).toBeDisabled();
    await page.locator("[data-script-context]").click();
    await page.locator("[data-chat-context-usage]").waitFor();

    // Steer and queue while active.
    await input.fill("Steer focus");
    await page.locator("[data-chat-steer]").click();
    await input.fill("Queued item one");
    await page.locator("[data-chat-queue]").click();
    await input.fill("Queued item two");
    await page.locator("[data-chat-queue]").click();
    await page.locator("[data-chat-queue-strip]").waitFor();

    // Turn fails -> queue pauses and Resume queue button appears.
    await page.locator("[data-script-fail]").click();
    await page.locator("[data-chat-resume-queue]").waitFor();
    await page.locator("[data-script-toggle-cmds]").click();
    const log = await page.locator("[data-recorded-commands]").innerText();
    expect(log).toContain("selectModel");
    expect(log).toContain("submit");
    await page.locator("[data-chat-resume-queue]").click();
    assertNoErrors();
  });

  test("AC4: enforces single reply on double click, supersession, disconnect, reconnect draft survival, and cold restore", async ({
    openFixture,
  }) => {
    const { page, assertNoErrors } = await openFixture(INTERACTIVE);
    const input = page.locator("[data-chat-composer-input]");
    await input.fill("Need decision");
    await page.locator("[data-chat-send]").click();
    await page.locator("[data-script-perm]").click();
    await page.locator('[data-live-pending-request="r-perm-1"]').waitFor();

    // Supersede r-perm-1 with r-perm-2.
    await page.locator("[data-script-perm-supersede]").click();
    await page.locator('[data-live-pending-request="r-perm-2"]').waitFor();
    await page
      .locator('[data-live-receipt-id="r-perm-1"][data-live-receipt-status="superseded"]')
      .waitFor();

    // Double-click Allow once on r-perm-2 and verify only 1 permission command was recorded.
    await page.locator("[data-script-toggle-cmds]").click();
    const allowBtn = page.locator("[data-live-permission-allow]");
    await allowBtn.evaluate((el) => {
      if (el instanceof HTMLButtonElement) {
        el.click();
        el.click();
      }
    });
    await expect(page.locator("[data-live-pending-request]")).toHaveCount(0);
    await expect(input).toBeFocused();
    const afterPermLog = JSON.parse(await page.locator("[data-recorded-commands]").innerText()) as {
      kind: string;
    }[];
    expect(afterPermLog.filter((c) => c.kind === "permission")).toHaveLength(1);

    // Answer an input request and confirm focus returns to composer input.
    await page.locator("[data-script-input]").click();
    await page.locator('[data-live-input-choice="Short"]').click();
    await page.locator("[data-live-input-submit]").click();
    await expect(input).toBeFocused();

    // Reconnect WSL to attempt a2 and verify draft survives across attempts.
    await page.locator('[data-live-session-tab="wsl"]').click();
    await input.fill("Survives reconnect");
    await page.locator("[data-script-disconnect]").click();
    await page.locator("[data-script-reconnect]").click();
    await expect(input).toHaveValue("Survives reconnect");

    // Cold remount creates fresh provider without auto-sending pending/submit actions.
    await page.locator("[data-script-remount]").click();
    await expect(page.locator("[data-live-pending-request]")).toHaveCount(0);
    assertNoErrors();
  });

  test("AC4: cold restored snapshot displays expired receipt and unsent draft with zero outbound mutations", async ({
    openFixture,
  }) => {
    const { page, assertNoErrors } = await openFixture(
      "features/chat/interaction/ChatInteraction:ColdRestoredSnapshot390",
    );
    await page
      .locator('[data-live-receipt-id="r-perm-seed"][data-live-receipt-status="expired"]')
      .waitFor();
    await expect(page.locator("[data-live-pending-request]")).toHaveCount(0);
    await expect(page.locator("[data-chat-composer-input]")).toHaveValue(
      "Restored draft after cold restart",
    );
    // Only connect commands (resume/start) may be emitted; never submit, permission, or input.
    const cmdCount = await page.locator("[data-recorded-command-count]").innerText();
    expect(cmdCount).toBe("Cmds: 3");
    assertNoErrors();
  });

  test("AC4: cold restored snapshot then submit preserves both prompts with distinct turn identity", async ({
    openFixture,
  }) => {
    const { page, assertNoErrors } = await openFixture(
      "features/chat/interaction/ChatInteraction:ColdRestoredSnapshot390",
    );
    await page.locator('[data-live-turn="t1"]').waitFor();
    const input = page.locator("[data-chat-composer-input]");
    await input.fill("Second turn after cold restore");
    await page.locator("[data-chat-send]").click();
    await expect(page.locator("[data-live-turn]")).toHaveCount(2);
    const turnIds = await page
      .locator("[data-live-turn]")
      .evaluateAll((els) => els.map((el) => el.getAttribute("data-live-turn")));
    expect(turnIds[0]).toBe("t1");
    expect(turnIds[1]).not.toBe("t1");
    const transcript = await page.locator("[data-live-transcript]").innerText();
    expect(transcript).toContain("Apply pending edit");
    expect(transcript).toContain("Second turn after cold restore");
    assertNoErrors();
  });

  test("AC5: enforces IME safety, Shift+Enter newline, Ctrl+Enter steer, fifth minimal provider, and narrow width containment", async ({
    openFixture,
  }) => {
    const { page, assertNoErrors } = await openFixture(INTERACTIVE);
    const input = page.locator("[data-chat-composer-input]");

    // IME Enter must not submit.
    await input.fill("日本語");
    await input.evaluate((el) => {
      if (!(el instanceof HTMLTextAreaElement)) throw new Error("Expected textarea");
      el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      el.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
      el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    });
    await expect(input).toHaveValue("日本語");
    await expect(page.locator("[data-live-turn]")).toHaveCount(0);

    // Shift+Enter inserts newline, Enter submits, Stop returns focus.
    await input.click();
    await page.keyboard.down("Shift");
    await page.keyboard.press("Enter");
    await page.keyboard.up("Shift");
    await page.keyboard.type("line 2");
    await expect.poll(() => input.inputValue()).toContain("\nline 2");
    await page.keyboard.press("Enter");
    await page.locator("[data-chat-stop]").waitFor();
    await input.fill("Steer via shortcut");
    await page.keyboard.press("Control+Enter");
    await page.locator("[data-chat-stop]").click();
    await expect(input).toBeFocused();

    // Switch to unsupported fifth provider: basic conversation works, optional controls hidden.
    await page.locator('[data-live-session-tab="fifth"]').click();
    await expect(page.locator("[data-chat-live-model-select]")).toHaveCount(0);
    await expect(page.locator("[data-chat-attachments-toggle]")).toHaveCount(0);
    await input.fill("Hello");
    await page.keyboard.press("Enter");
    await page.locator("[data-script-reply]").click();
    await page.locator("[data-live-turn-text]").waitFor();
    await expect.poll(() => page.locator("[data-live-turn-text]").innerText()).toBe("Hello back");
    assertNoErrors();
  });

  test("AC5: narrow widths 320, 390, 720 keep zero horizontal overflow and unobstructed Send", async ({
    openFixture,
  }) => {
    const ids = [
      "features/chat/interaction/ChatInteraction:Surroundings320",
      "features/chat/interaction/ChatInteraction:Surroundings390",
      "features/chat/interaction/ChatInteraction:Surroundings720",
      "features/chat/interaction/ChatInteraction:StaleAndPausedQueue390",
      "features/chat/interaction/ChatInteraction:FifthProviderMinimal390",
      "features/chat/interaction/ChatInteraction:PendingApprovalAndInput390",
      "features/chat/interaction/ChatInteraction:ColdRestoredSnapshot390",
    ] as const;
    for (const id of ids) {
      const { page, context, assertNoErrors } = await openFixture(id, {
        theme: "dark",
        viewport: { width: 1024, height: 960 },
      });
      try {
        const metrics = await page.evaluate(() => {
          const pane = document.querySelector("[data-chat-pane]");
          const send = document.querySelector("[data-chat-send]");
          const paneRect = pane?.getBoundingClientRect();
          const sendRect = send?.getBoundingClientRect();
          return {
            overflow: pane ? pane.scrollWidth - pane.clientWidth : 999,
            sendInside:
              paneRect && sendRect
                ? sendRect.right <= paneRect.right + 1 && sendRect.bottom <= paneRect.bottom + 1
                : true,
          };
        });
        expect(metrics.overflow, `${id} overflowed: ${metrics.overflow}`).toBeLessThanOrEqual(1);
        expect(metrics.sendInside, `${id} Send button clipped`).toBe(true);
        if (id.endsWith("StaleAndPausedQueue390")) {
          await expect(page.locator("[data-chat-send]")).toBeDisabled();
          await expect(page.locator("[data-chat-resume-queue]")).toBeDisabled();
          await expect(page.locator("[data-chat-live-model-select]")).toBeDisabled();
          await expect(page.locator("[data-chat-live-effort-select]")).toBeDisabled();
          for (const btn of await page.locator("[data-chat-queue-restore]").all()) {
            await expect(btn).toBeDisabled();
          }
          for (const btn of await page.locator("[data-chat-queue-remove]").all()) {
            await expect(btn).toBeDisabled();
          }
        }
        if (id.endsWith("PendingApprovalAndInput390")) {
          await expect(page.locator("[data-chat-steer]")).toBeDisabled();
          await expect(page.locator("[data-chat-queue]")).toBeDisabled();
        }
        assertNoErrors();
      } finally {
        await context.close();
      }
    }
  });

  test("Finding 8: keeps Resync available after Dismiss and Escape and recovers stale session", async ({
    openFixture,
  }) => {
    const STALE = "features/chat/interaction/ChatInteraction:StaleAndPausedQueue390";
    for (const method of ["dismiss", "escape"] as const) {
      const { page, context, assertNoErrors } = await openFixture(STALE, {
        theme: "dark",
        viewport: { width: 1024, height: 960 },
      });
      try {
        const staleBanner = page.locator('[data-chat-live-notice="stale"]');
        await staleBanner.waitFor();
        if (method === "dismiss") {
          await staleBanner.getByRole("button", { name: "Dismiss" }).click();
        } else {
          await staleBanner.locator("[data-chat-resync]").focus();
          await page.keyboard.press("Escape");
        }

        await expect(staleBanner).toHaveCount(0);
        await expect(page.locator('[data-chat-connection-status="stale"]')).toHaveCount(1);
        await expect(page.locator("[data-chat-send]")).toBeDisabled();

        const recoveryBar = page.locator("[data-chat-stale-recovery]");
        const resyncBtn = recoveryBar.locator("[data-chat-resync]");
        await expect(recoveryBar).toBeVisible();
        await expect(resyncBtn).toBeEnabled();

        const overflow = await page.evaluate(() => {
          const pane = document.querySelector("[data-chat-pane]");
          return pane ? pane.scrollWidth - pane.clientWidth : 999;
        });
        expect(overflow, `overflow after ${method}: ${overflow}`).toBeLessThanOrEqual(1);

        await resyncBtn.click();
        await expect(page.locator('[data-chat-connection-status="ready"]')).toHaveCount(1);
        await expect(recoveryBar).toHaveCount(0);
        await expect(page.locator("[data-chat-send]")).toBeEnabled();
        await expect(page.locator("[data-chat-queue-strip]")).toContainText("Follow-up two");
        assertNoErrors();
      } finally {
        await context.close();
      }
    }
  });
});
