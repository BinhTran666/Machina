import type { Page } from "@playwright/test";
import { expect, test } from "../../support/fixture-page";

const FIXTURE_ID = "workbench/IntegratedChatWorkbench:Integrated";

async function selectSession(page: Page, sessionTitle: RegExp) {
  await page.getByRole("button", { name: sessionTitle }).click();
}

test.describe("integrated workbench and embedded chat demo", () => {
  test("long transcript scrolls inside bounded center slot while keeping composer visible", async ({
    openFixture,
  }) => {
    const { page, assertNoErrors } = await openFixture(FIXTURE_ID, {
      viewport: { width: 1280, height: 820 },
    });

    const centerPane = page.getByRole("region", { name: "Active workspace session" });
    const transcript = page.getByRole("log", {
      name: "Conversation transcript for oak / review",
    });
    const composerInput = page.getByRole("textbox", { name: "Message for oak / review" });
    const sendButton = page.getByRole("button", { name: "Send message" });

    await expect(transcript).toBeVisible();
    await expect(composerInput).toBeVisible();
    await expect(sendButton).toBeVisible();
    await expect(sendButton).toBeEnabled();

    const bounds = await Promise.all([
      centerPane.boundingBox(),
      transcript.boundingBox(),
      composerInput.boundingBox(),
      sendButton.boundingBox(),
      transcript.evaluate((el) => ({
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
        scrollTop: el.scrollTop,
      })),
    ]);
    const [centerBox, transcriptBox, inputBox, sendBox, scrollState] = bounds;
    expect(centerBox).not.toBeNull();
    expect(transcriptBox).not.toBeNull();
    expect(inputBox).not.toBeNull();
    expect(sendBox).not.toBeNull();
    if (!centerBox || !transcriptBox || !inputBox || !sendBox) {
      throw new Error("Expected visible bounding boxes for center pane, transcript, and composer");
    }

    expect(scrollState.scrollHeight).toBeGreaterThan(scrollState.clientHeight);
    expect(inputBox.y).toBeGreaterThanOrEqual(centerBox.y);
    expect(sendBox.y + sendBox.height).toBeLessThanOrEqual(centerBox.y + centerBox.height + 1);
    expect(sendBox.x + sendBox.width).toBeLessThanOrEqual(centerBox.x + centerBox.width + 1);

    await transcript.evaluate((el) => {
      el.scrollTop = 0;
      el.dispatchEvent(new Event("scroll"));
    });
    const jumpButton = page.getByRole("button", { name: "Jump to latest" });
    await expect(jumpButton).toBeVisible();
    await jumpButton.click();

    await expect
      .poll(() => transcript.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight))
      .toBeLessThanOrEqual(4);

    assertNoErrors();
  });

  test("drafts remain isolated across oak/main and pine/main despite identical session id", async ({
    openFixture,
  }) => {
    const { page, assertNoErrors } = await openFixture(FIXTURE_ID, {
      viewport: { width: 1280, height: 820 },
    });

    await selectSession(page, /Build workbench shell/);
    const oakInput = page.getByRole("textbox", { name: "Message for oak / main" });
    await expect(oakInput).toBeVisible();
    await oakInput.fill("oak main draft stays isolated");

    await selectSession(page, /Stabilize relay reconnect/);
    const pineInput = page.getByRole("textbox", { name: "Message for pine / main" });
    await expect(pineInput).toBeVisible();
    await expect(pineInput).toHaveValue("");
    await pineInput.fill("pine main draft stays isolated");

    await selectSession(page, /Build workbench shell/);
    await expect(oakInput).toHaveValue("oak main draft stays isolated");

    await selectSession(page, /Stabilize relay reconnect/);
    await expect(pineInput).toHaveValue("pine main draft stays isolated");

    assertNoErrors();
  });

  test("resizing to 970px after maximizing both side panes keeps center >= 300px without overflow", async ({
    openFixture,
  }) => {
    const { page, assertNoErrors } = await openFixture(FIXTURE_ID, {
      viewport: { width: 1232, height: 820 },
    });

    await page.evaluate(() => {
      const frame = document.getElementById("component-fixture-frame");
      if (frame) frame.style.width = "100%";
    });

    const navHandle = page.getByRole("separator", { name: "Resize navigator pane" });
    const inspHandle = page.getByRole("separator", { name: "Resize inspector pane" });
    await expect(navHandle).toBeVisible();
    await expect(inspHandle).toBeVisible();

    await navHandle.focus();
    await page.keyboard.press("End");
    await expect(navHandle).toHaveAttribute("aria-valuenow", "400");
    await inspHandle.focus();
    await page.keyboard.press("End");
    await expect(inspHandle).toHaveAttribute("aria-valuenow", "420");

    // 1034px viewport minus 64px fixture stage padding = 970px workbench root width.
    await page.setViewportSize({ width: 1034, height: 820 });

    const workbench = page.getByRole("region", { name: "Active workspace session" });
    const transcript = page.getByRole("log", {
      name: "Conversation transcript for oak / review",
    });
    const composerInput = page.getByRole("textbox", { name: "Message for oak / review" });
    const sendButton = page.getByRole("button", { name: "Send message" });

    await expect
      .poll(async () => {
        const metrics = await page.evaluate(() => {
          const root = document.querySelector('[data-slot="workbench-root"]');
          return root ? Math.round(root.getBoundingClientRect().width) : 0;
        });
        return metrics;
      })
      .toBe(970);

    // Wait for Workbench's ResizeObserver to commit clamped side-pane widths before measuring.
    await expect
      .poll(async () => Number(await navHandle.getAttribute("aria-valuenow")))
      .toBeLessThan(400);

    const layoutMetrics = await page.evaluate(() => {
      const root = document.querySelector('[data-slot="workbench-root"]');
      return {
        docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        rootOverflow: root ? root.scrollWidth - root.clientWidth : -1,
      };
    });
    expect(layoutMetrics.docOverflow).toBeLessThanOrEqual(0);
    expect(layoutMetrics.rootOverflow).toBeLessThanOrEqual(0);

    const [centerBox, sendBox] = await Promise.all([
      workbench.boundingBox(),
      sendButton.boundingBox(),
    ]);
    expect(centerBox).not.toBeNull();
    expect(sendBox).not.toBeNull();
    if (!centerBox || !sendBox) {
      throw new Error("Expected center pane and send button bounding boxes at 970px");
    }

    expect(centerBox.width).toBeGreaterThanOrEqual(300);
    expect(sendBox.x + sendBox.width).toBeLessThanOrEqual(centerBox.x + centerBox.width + 1);
    expect(sendBox.y + sendBox.height).toBeLessThanOrEqual(centerBox.y + centerBox.height + 1);

    const transcriptScroll = await transcript.evaluate((el) => ({
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
    }));
    expect(transcriptScroll.scrollHeight).toBeGreaterThan(transcriptScroll.clientHeight);

    await composerInput.fill("Still editable at 970px");
    await expect(composerInput).toHaveValue("Still editable at 970px");
    await expect(sendButton).toBeEnabled();

    assertNoErrors();
  });

  test("active host-wsl loss halts pending pine/main turn, preserves draft, and rejects late chunks after recovery", async ({
    openFixture,
  }) => {
    const { page, assertNoErrors } = await openFixture(FIXTURE_ID, {
      viewport: { width: 1280, height: 820 },
    });

    await selectSession(page, /Stabilize relay reconnect/);
    await page.getByLabel("Next send scenario").selectOption("tool_permission");

    const pineInput = page.getByRole("textbox", { name: "Message for pine / main" });
    await pineInput.fill("Run targeted check before host drop");
    await page.getByRole("button", { name: "Send message" }).click();

    await expect(page.getByRole("region", { name: "Simulated permission required" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Allow once" })).toBeVisible();

    await pineInput.fill("Keep this pine draft across reconnect");
    await page.getByRole("button", { name: "Simulate host-wsl loss" }).click();

    await expect(page.getByRole("heading", { name: "Execution host unavailable" })).toBeVisible();
    await expect(page.getByRole("region", { name: "Simulated permission required" })).toHaveCount(
      0,
    );
    await expect(pineInput).toHaveCount(0);

    await page.getByRole("button", { name: "Retry connection" }).click();

    await expect(pineInput).toBeVisible();
    await expect(pineInput).toHaveValue("Keep this pine draft across reconnect");
    const pineTranscript = page.getByRole("log", {
      name: "Conversation transcript for pine / main",
    });
    await expect(pineTranscript).toContainText("Run targeted check before host drop");
    await expect(page.getByRole("region", { name: "Simulated permission required" })).toHaveCount(
      0,
    );
    await expect(page.getByRole("button", { name: /Next step/ })).toHaveCount(0);
    await expect(pineTranscript.locator("[data-chat-permission-receipt]")).toContainText(
      "Cancelled",
    );

    await page.getByRole("button", { name: "Inject late chunk" }).click();
    await expect(page.getByText(/Rejected events: 1/)).toBeVisible();
    await expect(pineTranscript).not.toContainText("LATE SIMULATED CHUNK");

    assertNoErrors();
  });

  test("background host-wsl loss interrupts pine/main while leaving active oak/main approval and draft intact", async ({
    openFixture,
  }) => {
    const { page, assertNoErrors } = await openFixture(FIXTURE_ID, {
      viewport: { width: 1280, height: 820 },
    });

    await selectSession(page, /Stabilize relay reconnect/);
    await page.getByLabel("Next send scenario").selectOption("tool_permission");

    const pineInput = page.getByRole("textbox", { name: "Message for pine / main" });
    await pineInput.fill("Pine background approval turn");
    await page.getByRole("button", { name: "Send message" }).click();
    await expect(page.getByRole("region", { name: "Simulated permission required" })).toBeVisible();
    await pineInput.fill("Pine background draft survives");

    await selectSession(page, /Build workbench shell/);
    const oakInput = page.getByRole("textbox", { name: "Message for oak / main" });
    await oakInput.fill("Oak healthy approval turn");
    await page.getByRole("button", { name: "Send message" }).click();
    await expect(page.getByRole("region", { name: "Simulated permission required" })).toBeVisible();
    await oakInput.fill("Oak healthy draft survives");

    await page.getByRole("button", { name: "Simulate host-wsl loss" }).click();

    await expect(page.getByRole("heading", { name: "Execution host unavailable" })).toHaveCount(0);
    await expect(page.getByRole("region", { name: "Simulated permission required" })).toBeVisible();
    await expect(oakInput).toHaveValue("Oak healthy draft survives");

    await page.getByRole("button", { name: "Allow once" }).click();
    const oakTranscript = page.getByRole("log", {
      name: "Conversation transcript for oak / main",
    });
    await expect(page.getByRole("region", { name: "Simulated permission required" })).toHaveCount(
      0,
    );
    await expect(oakTranscript.locator("[data-chat-permission-receipt]")).toContainText(
      "Allowed once",
    );
    await expect(oakTranscript).toContainText("Simulated test summary");

    await selectSession(page, /Stabilize relay reconnect/);
    await expect(page.getByRole("heading", { name: "Execution host unavailable" })).toBeVisible();

    await page.getByRole("button", { name: "Restore host-wsl" }).click();
    await expect(pineInput).toBeVisible();
    await expect(pineInput).toHaveValue("Pine background draft survives");
    const pineTranscript = page.getByRole("log", {
      name: "Conversation transcript for pine / main",
    });
    await expect(pineTranscript).toContainText("Pine background approval turn");
    await expect(pineTranscript.locator("[data-chat-permission-receipt]")).toContainText(
      "Cancelled",
    );
    await expect(page.getByRole("region", { name: "Simulated permission required" })).toHaveCount(
      0,
    );
    await expect(page.getByRole("button", { name: /Next step/ })).toHaveCount(0);

    await page.getByRole("button", { name: "Inject late chunk" }).click();
    await expect(page.getByText(/Rejected events: 1/)).toBeVisible();
    await expect(pineTranscript).not.toContainText("LATE SIMULATED CHUNK");

    await selectSession(page, /Build workbench shell/);
    await expect(oakInput).toHaveValue("Oak healthy draft survives");
    await expect(oakTranscript.locator("[data-chat-permission-receipt]")).toContainText(
      "Allowed once",
    );

    assertNoErrors();
  });

  test("late stale oak/review selection cannot overwrite newer pine/main selection", async ({
    openFixture,
  }) => {
    const { page, assertNoErrors } = await openFixture(FIXTURE_ID, {
      viewport: { width: 1280, height: 820 },
    });

    await page.getByRole("button", { name: "Simulate stale oak/review" }).click();
    await expect(
      page.getByRole("log", { name: "Conversation transcript for pine / main" }),
    ).toBeVisible();

    await expect(
      page.getByText("Blocked late oak/review selection; kept pine/main."),
    ).toBeVisible();
    await expect(
      page.getByRole("log", { name: "Conversation transcript for pine / main" }),
    ).toBeVisible();
    await expect(page.getByRole("textbox", { name: "Message for pine / main" })).toBeVisible();

    assertNoErrors();
  });
});
