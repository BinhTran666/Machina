import path from "node:path";
import { expect, test } from "../support/desktop-app-page";
import { createJsonlStdioBackend } from "../support/jsonl-host-bridge";
import { runCombinedAc1Scenario } from "../support/production-scenarios";

test("desktop sends each prompt once through Tauri and the daemon", async ({ openDesktopApp }) => {
  const target = path.resolve(process.env.CARGO_TARGET_DIR ?? "../../target", "debug");
  const suffix = process.platform === "win32" ? ".exe" : "";
  const bridge = createJsonlStdioBackend({
    command: path.join(target, "examples", `offline_route${suffix}`),
    args: [path.join(target, `machina-daemon${suffix}`), "--stdio"],
    env: { ...process.env, FORCE_COLOR: undefined, OFFLINE_NODE: process.execPath },
    shellInfo: {
      protocolVersion: 1,
      os:
        process.platform === "win32"
          ? "windows"
          : process.platform === "darwin"
            ? "macos"
            : "linux",
      arch: process.arch,
    },
  });
  try {
    const { page, assertNoErrors } = await openDesktopApp({ backend: bridge.backend });
    const trace = await runCombinedAc1Scenario(page);
    expect(trace).toEqual(["inspect-1", "reply-1", "end_turn", "inspect-2", "reply-2", "end_turn"]);
    for (let reload = 0; reload < 2; reload++) {
      await page.reload();
      await expect(
        page.locator('[data-chat-pane][data-chat-connection-status="ready"]'),
      ).toBeVisible();
      await expect(page.locator("[data-transcript-viewport]")).toContainText("reply-2");
    }
    assertNoErrors();
  } finally {
    await bridge.close();
  }
  expect(bridge.getStderrLines()).toContain(JSON.stringify({ delivered: ["first", "second"] }));
});
