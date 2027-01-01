import { expect, type Page } from "@playwright/test";

export type OpenAndStartOptions = {
  readonly worktreeId: string;
  readonly providerLabel?: string | undefined;
  readonly providerName?: string | undefined;
  readonly wslDistro?: string | undefined;
};

/**
 * Reusable production scenario helpers callable against either a controlled
 * typed invoke backend or a real native Tauri/daemon backend.
 */
export async function openWorktreeAndStartSession(
  page: Page,
  options: OpenAndStartOptions,
): Promise<void> {
  await expect(page.locator('[data-slot="workbench-root"]')).toBeVisible();
  await expect(page.locator('[data-slot="header-demo-badge"]')).toHaveCount(0);
  await expect(page.locator('[data-slot="status-bar-demo-label"]')).toHaveCount(0);

  await page.getByLabel("Worktree path or ID").fill(options.worktreeId);
  if (options.wslDistro) {
    await page.getByLabel("Execution host").selectOption("__custom_wsl__");
    await page.getByLabel("WSL distribution").fill(options.wslDistro);
  }
  await page
    .locator('[data-slot="worktree-launch-panel"]')
    .getByRole("button", { name: "Open worktree" })
    .click();

  await expect(page.locator("[data-agent-picker-panel]")).toBeVisible();
  const matchText = options.providerLabel ?? options.providerName;
  const rows = matchText
    ? page.locator("[data-agent-picker-select]").filter({ hasText: matchText })
    : page.locator("[data-agent-picker-select]:not(:disabled)");
  await expect(rows.first()).toBeVisible();
  await rows.first().click();
  await page.locator("[data-start-session]").click();
  await expect(page.locator('[data-chat-pane][data-chat-connection-status="ready"]')).toBeVisible();
}

export async function runCombinedAc1Scenario(
  page: Page,
  options?: {
    readonly worktreeId?: string | undefined;
    readonly providerName?: string | undefined;
  },
): Promise<readonly string[]> {
  await openWorktreeAndStartSession(page, {
    worktreeId: options?.worktreeId ?? "test",
    providerName: options?.providerName ?? "OpenCode",
  });
  return runAc1TwoTurnScenario(page);
}

export async function submitPrompt(page: Page, text: string): Promise<void> {
  const input = page.locator("[data-chat-composer-input]");
  await input.fill(text);
  await page.locator("[data-chat-send]").click();
}

export async function extractAc1DesktopTrace(page: Page): Promise<readonly string[]> {
  return page.evaluate(() => {
    const result: string[] = [];
    const groups = document.querySelectorAll("[data-transcript-turn-group]");
    for (const group of groups) {
      for (const tool of group.querySelectorAll("[data-transcript-tool-card]")) {
        const id = tool.getAttribute("data-transcript-tool-card");
        if (id) result.push(id);
      }
      const assistant = group.querySelector('[data-transcript-entry-kind="assistant_turn"]');
      if (assistant) {
        for (const p of assistant.querySelectorAll("p")) {
          const text = p.textContent?.trim();
          if (text === "reply-1" || text === "reply-2") result.push(text);
        }
        if (assistant.getAttribute("data-turn-stop-reason") === "endTurn") {
          result.push("end_turn");
        }
      }
    }
    return result;
  });
}

export async function runAc1TwoTurnScenario(page: Page): Promise<readonly string[]> {
  await submitPrompt(page, "first");
  await expect(page.locator('[data-transcript-tool-card="inspect-1"]')).toBeVisible();
  await expect(page.locator("[data-transcript-viewport]")).toContainText("reply-1");
  await expect(
    page.locator(
      '[data-transcript-entry-kind="assistant_turn"][data-turn-status="completed"][data-turn-stop-reason="endTurn"]',
    ),
  ).toHaveCount(1);

  await submitPrompt(page, "second");
  await expect(page.locator('[data-transcript-tool-card="inspect-2"]')).toBeVisible();
  await expect(page.locator("[data-transcript-viewport]")).toContainText("reply-2");
  await expect(
    page.locator(
      '[data-transcript-entry-kind="assistant_turn"][data-turn-status="completed"][data-turn-stop-reason="endTurn"]',
    ),
  ).toHaveCount(2);

  return extractAc1DesktopTrace(page);
}

export async function verifyScrollContainmentAndJump(page: Page): Promise<void> {
  const centerPane = page.getByRole("region", { name: "Active workspace session" });
  const viewport = page.locator("[data-transcript-viewport]");
  const sendButton = page.locator("[data-chat-send]");

  const scrollState = await viewport.evaluate((el) => ({
    scrollHeight: el.scrollHeight,
    clientHeight: el.clientHeight,
  }));
  expect(scrollState.scrollHeight).toBeGreaterThan(scrollState.clientHeight);

  const [centerBox, sendBox] = await Promise.all([
    centerPane.boundingBox(),
    sendButton.boundingBox(),
  ]);
  expect(centerBox).not.toBeNull();
  expect(sendBox).not.toBeNull();
  if (centerBox && sendBox) {
    expect(sendBox.y + sendBox.height).toBeLessThanOrEqual(centerBox.y + centerBox.height + 1);
    expect(sendBox.x + sendBox.width).toBeLessThanOrEqual(centerBox.x + centerBox.width + 1);
  }

  await viewport.evaluate((el) => {
    el.scrollTop = 0;
    el.dispatchEvent(new Event("scroll"));
  });
  const jumpButton = page.locator("[data-transcript-jump-to-latest]");
  await expect(jumpButton).toBeVisible();
  await jumpButton.click();
  await expect
    .poll(() => viewport.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight))
    .toBeLessThanOrEqual(4);
}
