import assert from "node:assert/strict";

// Compare independent peer and desktop observations, including the quiet period after disconnect.
export function verifyRoute(delivered: readonly string[], desktop: readonly string[]) {
  assert.deepEqual(delivered, ["first", "second"], "unexpected peer delivery");
  assert.deepEqual(
    desktop,
    ["inspect-1", "reply-1", "end_turn", "inspect-2", "reply-2", "end_turn"],
    "unexpected desktop trace",
  );
}
