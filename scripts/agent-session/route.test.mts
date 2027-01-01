import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { verifyRoute } from "./route.mts";

test("a live route needs both peer deliveries and ordered desktop observations", () => {
  const requests = [
    ["initialize", { protocolVersion: 1 }],
    ["session/new", {}],
    ...["first", "second"].map((text) => [
      "session/prompt",
      { sessionId: "offline", prompt: [{ type: "text", text }] },
    ]),
  ].map(([method, params], i) => JSON.stringify({ jsonrpc: "2.0", id: i + 1, method, params }));
  const peer = spawnSync(
    process.execPath,
    [
      ...process.execArgv.filter((arg) => arg !== "--test"),
      fileURLToPath(new URL("./peer.mts", import.meta.url)),
    ],
    { input: `${requests.join("\n")}\n`, encoding: "utf8", timeout: 10000 },
  );
  assert.equal(peer.status, 0, peer.stderr);
  const delivered = peer.stderr.trim().split("\n");
  const observations = peer.stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .flatMap((frame) => {
      const update = frame.params?.update;
      if (update) return [update.toolCallId ?? update.content.text];
      return frame.result.stopReason ? [frame.result.stopReason] : [];
    });
  verifyRoute(delivered, observations);
  assert.throws(() => verifyRoute([], observations), /delivery/);
  assert.throws(() => verifyRoute([...delivered, "first"], observations), /delivery/);
  assert.throws(() => verifyRoute(delivered, [...observations, "simulated reply"]), /desktop/);
  assert.throws(
    () => verifyRoute(delivered, [observations[3], ...observations.slice(1)]),
    /desktop/,
  );
});
