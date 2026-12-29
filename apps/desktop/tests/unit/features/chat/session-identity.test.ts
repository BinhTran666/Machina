import { matchesPendingReply, type ChatView } from "../../../../src/features/chat/session-contract";
import {
  decodeCommandFrame,
  decodeEventFrame,
  isNextLiveEvent,
} from "../../../../src/features/chat/session-frames";
import { capabilities, decodeSessionScope } from "../../../../src/features/chat/session-codec";
import {
  createChatStore,
  reduceChatStore,
  selectSessionState,
} from "../../../../src/features/chat/conversation-reducer";
import { expect, it } from "vitest";
import {
  isSameSession,
  toSessionKey,
  toConversationKey,
} from "../../../../src/features/chat/session-identity";

const ids = {
  worktreeId: "Oak/a",
  sessionId: "main",
  providerId: "fifth",
  profileId: 1,
  attemptId: "a1",
};
const windows = decodeSessionScope({ ...ids, host: { kind: "windows" } });
const ubuntu = decodeSessionScope({ ...ids, host: { kind: "wsl", distro: "Ubuntu" } });
const reconnected = decodeSessionScope({ ...ubuntu, attemptId: "a2" });

it("separates identical worktree and session IDs across hosts and attempts", () => {
  expect(toSessionKey(windows)).not.toBe(toSessionKey(ubuntu));
  expect(isSameSession(ubuntu, reconnected)).toBe(false);
  expect(toConversationKey(ubuntu)).toBe(toConversationKey(reconnected));
  expect(toSessionKey(ubuntu)).not.toBe(toSessionKey({ worktreeId: "Oak/a", sessionId: "main" }));
});

it("preserves case, separators, provider, distro and profile identity", () => {
  for (const changed of [
    { host: { kind: "wsl", distro: "ubuntu" } },
    { worktreeId: "oak/a" },
    { worktreeId: "Oak", sessionId: "a/main" },
    { profileId: 2 },
    { providerId: "Fifth" },
  ]) {
    expect(isSameSession(ubuntu, decodeSessionScope({ ...ubuntu, ...changed }))).toBe(false);
  }
});

it("drops old answers and terminal events after reconnect even when all provider IDs repeat", () => {
  const turn = { turnId: "t1", submissionId: "s1" };
  const command = decodeCommandFrame({
    protocolVersion: 1,
    scope: ubuntu,
    command: { kind: "permission", turn, requestId: "r1", decision: "allowOnce" },
  }).command;
  const request = decodeEventFrame({
    protocolVersion: 1,
    scope: reconnected,
    sequence: 4,
    event: {
      kind: "turn",
      turn,
      update: {
        kind: "permissionRequested",
        requestId: "r1",
        toolCallId: "tool1",
        action: "edit",
        target: "note.txt",
      },
    },
  }).event;
  if (
    command.kind !== "permission" ||
    request.kind !== "turn" ||
    request.update.kind !== "permissionRequested"
  ) {
    throw new Error("Expected permission pair");
  }
  const view: ChatView = {
    scope: reconnected,
    capabilities: capabilities({ permissions: true }),
    model: null,
    turns: [],
    draft: "",
    pending: { turn: request.turn, request: request.update },
    error: null,
    onReply: () => {},
  };
  const event = { kind: "turn", turn, update: { kind: "completed", reason: "endTurn" } };
  for (const scope of [windows, ubuntu, reconnected]) {
    expect(matchesPendingReply(view, { scope, command })).toBe(scope === reconnected);
    const frame = decodeEventFrame({ protocolVersion: 1, scope, sequence: 5, event });
    expect(isNextLiveEvent(frame, reconnected, 4)).toBe(scope === reconnected);
  }
  expect(matchesPendingReply({ ...view, scope: windows }, { scope: windows, command })).toBe(true);
  expect(matchesPendingReply({ ...view, pending: null }, { scope: reconnected, command })).toBe(
    false,
  );
});

it("does not lose execution scope when copying simulator sessions", () => {
  let store = createChatStore();
  for (const session of [windows, ubuntu, reconnected]) {
    store = reduceChatStore(store, { type: "set_draft", session, draft: toSessionKey(session) });
  }
  for (const session of [windows, ubuntu, reconnected]) {
    const state = selectSessionState(store, session);
    expect(state.session).toEqual(session);
    expect(state.draft).toBe(toSessionKey(session));
  }
});
