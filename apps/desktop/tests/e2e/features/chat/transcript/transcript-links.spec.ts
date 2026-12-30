import { expect, test } from "../../../../support/fixture-page";

test("links show destination and copy it without navigating, Escape restores focus", async ({
  openFixture,
}) => {
  const { page, context, assertNoErrors } = await openFixture(
    "features/chat/FormattedMessageContent:linksAndHostileMarkup",
  );
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const link = page.getByRole("link", { name: "Machina docs" });
  await link.hover();
  const menu = page.getByRole("dialog", { name: "Open link" });
  await expect(menu).toBeVisible({ timeout: 2000 });
  await expect(menu).toContainText("https://example.com/docs/transcript");
  await menu.getByRole("button", { name: "Copy link" }).click();
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toBe("https://example.com/docs/transcript");
  await page.keyboard.press("Escape");
  await expect(link).toBeFocused();
  await link.press("Enter");
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("button", { name: /System Browser/ })).toBeVisible();
  expect(context.pages()).toHaveLength(1);
  assertNoErrors();
});

test("native menu disables in-app browsing and dispatches only explicit web and email actions", async ({
  openFixture,
}) => {
  const { page, context, assertNoErrors } = await openFixture(
    "features/chat/transcript/TranscriptLink:linkMenu",
  );
  const calls: unknown[] = [];
  await page.exposeFunction("trackOpen", (command: string, args: unknown) => {
    calls.push([command, args]);
  });
  await page.evaluate(() => {
    Object.defineProperty(window, "isTauri", { value: true });
    Object.defineProperty(window, "__TAURI_INTERNALS__", {
      value: { invoke: Reflect.get(window, "trackOpen") },
    });
  });
  await page.keyboard.press("Escape");
  const link = page.getByRole("link", { name: "Review discussion" });
  const menu = page.getByRole("dialog", { name: "Open link" });
  await link.click();
  await expect(menu.getByRole("button", { name: /Machina Browser/ })).toBeDisabled();
  await expect(menu.getByRole("button", { name: "Open in new tab" })).toBeDisabled();
  await link.click({ modifiers: ["ControlOrMeta", "Shift"] });
  expect(calls).toEqual([]);
  const web = [
    "open_system_link",
    { href: "https://github.com/Machina-corp/Machina/pull/41#discussion_r5096163808" },
  ];
  await menu.getByRole("button", { name: /System Browser/ }).click();
  await expect.poll(() => calls).toEqual([web]);
  await link.click({ modifiers: ["ControlOrMeta"] });
  await expect.poll(() => calls).toEqual([web, web]);
  await link.click();
  await menu.getByRole("button", { name: "Link settings" }).click();
  await menu.getByRole("button", { name: "System Browser" }).click();
  await page.keyboard.press("Escape");
  await link.click();
  await expect.poll(() => calls).toEqual([web, web, web]);
  await page.getByRole("link", { name: "Email" }).click();
  await expect(menu.getByRole("button", { name: /Machina Browser/ })).toHaveCount(0);
  await menu.getByRole("button", { name: /Mail app/ }).click();
  await expect
    .poll(() => calls)
    .toEqual([web, web, web, ["open_system_link", { href: "mailto:dev@example.org" }]]);
  expect(context.pages()).toHaveLength(1);
  assertNoErrors();
});

test("narrow preview fits the URL and opens a separate tab without opener access", async ({
  openFixture,
}) => {
  const { page, context, assertNoErrors } = await openFixture(
    "features/chat/transcript/TranscriptLink:narrowMenu",
    { viewport: { width: 320, height: 520 }, theme: "light" },
  );
  const menu = page.getByRole("dialog", { name: "Open link" });
  await expect(menu).toBeVisible();
  expect(
    await menu.evaluate(
      (el) =>
        el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= window.innerWidth,
    ),
  ).toBe(true);
  await context.route("https://github.com/**", (route) =>
    route.fulfill({ body: "local preview", contentType: "text/html" }),
  );
  const opened = context.waitForEvent("page");
  await menu.getByRole("button", { name: "Open in new tab" }).click();
  const tab = await opened;
  await tab.waitForLoadState();
  expect(tab.url()).toBe("https://github.com/Machina-corp/Machina/pull/41#discussion_r5096163808");
  expect(await tab.evaluate(() => window.opener === null)).toBe(true);
  assertNoErrors();
});
