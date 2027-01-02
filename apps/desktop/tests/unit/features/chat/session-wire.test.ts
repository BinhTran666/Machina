import { expect, expectTypeOf, it } from "vitest";
import fixture from "../../../../../../tests/compatibility/agent-sessions-v1.json";
import {
  decodeCatalogReply,
  decodeSessionScope,
} from "../../../../src/features/chat/session-codec";
import {
  decodeCommandFrame,
  decodeEventFrame,
  decodeHostSessionSnapshot,
  isNextLiveEvent,
} from "../../../../src/features/chat/session-frames";
import type {
  SessionCommand,
  TurnUpdate,
  SessionId,
  RequestId,
  TurnId,
  SubmissionId,
} from "../../../../src/bindings/bindings";

const { protocolVersion, rich, minimal } = fixture;
const scope = decodeSessionScope(rich.scope);
const turn = { turnId: "t1", submissionId: "s1" };
const answer = { kind: "permission", turn, requestId: "r1", decision: "deny" };
const frame = { protocolVersion, scope, command: answer };

it("decodes the independent catalog and both traces against the generated bindings", () => {
  const catalog = decodeCatalogReply(fixture.catalog);
  expect(catalog).toEqual(fixture.catalog);
  expect(catalog.entries[0]?.adapterAccount).toBe("unknown");
  for (const trace of [minimal, rich]) {
    const session = decodeSessionScope(trace.scope);
    let after = 0;
    const deltas: string[] = [];
    for (const step of trace.steps) {
      const cmd = decodeCommandFrame({ protocolVersion, scope: session, command: step.command });
      expect(cmd.command).toEqual(step.command);
      for (const entry of step.events) {
        const decoded = decodeEventFrame({ protocolVersion, scope: session, ...entry });
        expect(isNextLiveEvent(decoded, session, after)).toBe(true);
        after++;
        expect(isNextLiveEvent(decoded, session, after)).toBe(false);
        if (trace === minimal && decoded.event.kind === "ready") {
          expect(Object.values(decoded.event.capabilities).every((v) => v === false)).toBe(true);
          expect(decoded.event.capabilities).not.toHaveProperty("futureGrant");
          expect(decoded.event).not.toHaveProperty("extra");
        } else {
          expect(decoded.event).toEqual(entry.event);
        }
        if (decoded.event.kind === "turn" && decoded.event.update.kind === "text") {
          deltas.push(decoded.event.update.delta);
        }
      }
    }
    expect(deltas.join("")).toBe(trace === rich ? "Unchanged.Edit denied." : "Hello back");
    expect(after).toBe(trace === rich ? 15 : 3);
  }
});

it("covers queueing, steering, replay, stop, delivery evidence and error fixtures", () => {
  const commands: SessionCommand[] = fixture.additionalCommands.map(
    (command) => decodeCommandFrame({ ...frame, command }).command,
  );
  expect(commands).toEqual(fixture.additionalCommands);
  const updates: TurnUpdate[] = fixture.additionalUpdates.map((update) => {
    const decoded = decodeEventFrame({
      protocolVersion,
      scope,
      sequence: 1,
      event: { kind: "turn", turn, update },
    });
    if (decoded.event.kind !== "turn") throw new Error("Expected turn");
    return decoded.event.update;
  });
  expect(updates).toEqual(fixture.additionalUpdates);
});

it("rejects incompatible or malformed requests without reflecting their content", () => {
  expect(decodeCommandFrame(frame)).toEqual(frame);
  for (const bad of [
    { ...frame, protocolVersion: 2 },
    { ...frame, scope: { ...scope, profileId: "private@example.invalid" } },
    { ...frame, scope: { ...scope, host: { kind: "wsl" } } },
    { ...frame, scope: { ...scope, attemptId: " " } },
    { ...frame, scope: { ...scope, worktreeId: "\u0000bad" } },
    { ...frame, scope: { ...scope, sessionId: "x".repeat(257) } },
    { ...frame, command: { ...answer, turn: { turnId: "t1" } } },
    { ...frame, command: { ...answer, decision: "allowAlways" } },
    { ...frame, command: { ...answer, requestId: undefined } },
    { ...frame, command: Object.create(answer) },
    { ...frame, command: { ...answer, bypass: true } },
    { ...frame, command: { kind: "runShell" } },
  ]) {
    expect(() => decodeCommandFrame(bad)).toThrow("Invalid agent session message");
  }
  const event = { kind: "ready", model: null, capabilities: { steer: "true" } };
  expect(() => decodeEventFrame({ protocolVersion, scope, sequence: 1, event })).toThrow(TypeError);
  for (const sequence of [0, -1, 0.5, 2 ** 32]) {
    expect(() =>
      decodeEventFrame({
        protocolVersion,
        scope,
        sequence,
        event: { kind: "error", error: "stale" },
      }),
    ).toThrow(TypeError);
  }
});

it("accepts and discards descriptive fields in ready.model while rejecting them in commands", () => {
  const ready = decodeEventFrame({
    protocolVersion,
    scope,
    sequence: 1,
    event: {
      kind: "ready",
      capabilities: {},
      model: { modelId: "m", effort: null, displayName: "M" },
    },
  });
  expect(ready.event).toEqual({
    kind: "ready",
    capabilities: {
      resume: false,
      queue: false,
      steer: false,
      permissions: false,
      input: false,
      attachments: false,
      mcp: false,
      modelSelection: false,
      effort: false,
      plans: false,
      context: false,
      childWork: false,
    },
    model: { modelId: "m", effort: null },
  });
  if (ready.event.kind !== "ready" || ready.event.model === null) {
    throw new Error("Expected ready event with model");
  }
  expect(ready.event.model).not.toHaveProperty("displayName");

  for (const command of [
    { kind: "selectModel", model: { modelId: "m", effort: null, displayName: "M" } },
    {
      kind: "start",
      model: { modelId: "m", effort: null, displayName: "M" },
      mcpServers: [],
    },
  ]) {
    expect(() => decodeCommandFrame({ protocolVersion, scope, command })).toThrow(
      "Invalid agent session message",
    );
  }
});

it("keeps different wire ID roles non-interchangeable", () => {
  expectTypeOf<SessionId>().not.toMatchTypeOf<RequestId>();
  expectTypeOf<TurnId>().not.toMatchTypeOf<SubmissionId>();
});

it("decodes read-only host session snapshots, strips descriptive fields, and rejects malformed ones", () => {
  for (const key of ["running", "awaitingAck", "cancelling"] as const) {
    const raw = fixture.snapshots[key];
    expect(decodeHostSessionSnapshot(raw)).toEqual(raw);
  }
  const idle = decodeHostSessionSnapshot(fixture.snapshots.idle);
  expect(idle.activeTurn).toBeNull();
  expect(Object.values(idle.capabilities).every((v) => v === false)).toBe(true);
  expect(idle).not.toHaveProperty("extra");
  expect(idle.capabilities).not.toHaveProperty("futureGrant");
  expect(idle.model).not.toHaveProperty("displayName");

  const valid = fixture.snapshots.running;
  for (const bad of [
    { ...valid, protocolVersion: 2 },
    { ...valid, scope: { ...valid.scope, host: { kind: "wsl" } } },
    { ...valid, sequence: -1 },
    { ...valid, capabilities: { steer: "yes" } },
    { ...valid, activeTurn: { turn: valid.activeTurn.turn, state: "pendingApproval" } },
    { ...valid, activeTurn: { turn: { turnId: "t1" }, state: "running" } },
  ]) {
    expect(() => decodeHostSessionSnapshot(bad)).toThrow(TypeError);
  }
});
