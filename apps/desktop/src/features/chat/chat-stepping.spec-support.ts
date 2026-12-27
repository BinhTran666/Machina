import type { Page } from "@playwright/test";
import { expect } from "../../test-support/fixture-page";

export async function stepUntil(
  page: Page,
  predicate: () => Promise<boolean>,
  maxSteps = 25,
): Promise<void> {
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
  expect(await predicate(), `Predicate was not met within ${maxSteps} steps`).toBe(true);
}
