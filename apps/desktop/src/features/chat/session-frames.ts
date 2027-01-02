import type {
  ActiveTurnSnapshot,
  AttachmentId,
  CommandFrame,
  EventFrame,
  HostSessionSnapshot,
  ServerId,
  SessionCommand,
  SessionEvent,
  SessionScope,
  TurnUpdate,
} from "../../bindings/bindings";
import {
  capabilities,
  decodeSessionScope,
  fields,
  id,
  list,
  oneOf,
  ordinal,
  readySelection,
  selection,
  text,
  turnRef,
  uint,
  version,
} from "./session-codec";
import { isSameSession } from "./session-identity";

const decision = (value: unknown) => oneOf(value, "allowOnce", "deny", "dismiss");
const errorCode = (value: unknown) =>
  oneOf(
    value,
    "invalid",
    "stale",
    "unsupported",
    "unavailable",
    "authenticationRequired",
    "interrupted",
    "conflict",
    "timeout",
  );
const toolStatus = (value: unknown) =>
  oneOf(value, "pending", "running", "completed", "denied", "failed", "cancelled");

function command(value: unknown): SessionCommand {
  const v = fields(value);
  const kind = oneOf(
    v.kind,
    "start",
    "resume",
    "submit",
    "stop",
    "selectModel",
    "permission",
    "input",
    "saveDraft",
  );
  switch (kind) {
    case "start":
      fields(value, ["kind", "model", "mcpServers"]);
      return {
        kind,
        model: v.model == null ? null : selection(v.model),
        mcpServers: list(v.mcpServers, id<ServerId>),
      };
    case "resume":
      fields(value, ["kind", "after"]);
      return { kind, after: uint(v.after) };
    case "selectModel":
      fields(value, ["kind", "model"]);
      return { kind, model: selection(v.model) };
    case "submit":
      fields(value, ["kind", "turn", "mode", "text", "attachments"]);
      return {
        kind,
        turn: turnRef(v.turn),
        mode: oneOf(v.mode, "send", "queue", "steer"),
        text: text(v.text),
        attachments: list(v.attachments, id<AttachmentId>),
      };
    case "stop":
      fields(value, ["kind", "turn"]);
      return { kind, turn: turnRef(v.turn) };
    case "permission":
      fields(value, ["kind", "turn", "requestId", "decision"]);
      return {
        kind,
        turn: turnRef(v.turn),
        requestId: id(v.requestId),
        decision: decision(v.decision),
      };
    case "input":
      fields(value, ["kind", "turn", "requestId", "answer"]);
      return { kind, turn: turnRef(v.turn), requestId: id(v.requestId), answer: text(v.answer) };
    case "saveDraft":
      fields(value, ["kind", "text"]);
      return { kind, text: text(v.text) };
  }
}

export function decodeCommandFrame(value: unknown): CommandFrame {
  const v = fields(value, ["protocolVersion", "scope", "command"]);
  return {
    protocolVersion: version(v.protocolVersion),
    scope: decodeSessionScope(v.scope),
    command: command(v.command),
  };
}

function update(value: unknown): TurnUpdate {
  const v = fields(value);
  const kind = oneOf(
    v.kind,
    "delivery",
    "text",
    "tool",
    "diff",
    "plan",
    "context",
    "childWork",
    "permissionRequested",
    "permissionResolved",
    "inputRequested",
    "inputResolved",
    "completed",
    "failed",
  );
  switch (kind) {
    case "delivery":
      return { kind, state: oneOf(v.state, "queued", "acknowledged", "notSent", "unconfirmed") };
    case "text":
      return { kind, delta: text(v.delta) };
    case "tool":
      return {
        kind,
        toolCallId: id(v.toolCallId),
        title: text(v.title),
        status: toolStatus(v.status),
        output: text(v.output),
      };
    case "diff":
      return { kind, toolCallId: id(v.toolCallId), path: text(v.path), patch: text(v.patch) };
    case "plan":
      return { kind, steps: list(v.steps, text) };
    case "context":
      return { kind, used: uint(v.used), limit: uint(v.limit) };
    case "childWork":
      return { kind, taskId: id(v.taskId), title: text(v.title), status: toolStatus(v.status) };
    case "permissionRequested":
      return {
        kind,
        requestId: id(v.requestId),
        toolCallId: id(v.toolCallId),
        action: text(v.action),
        target: text(v.target),
      };
    case "permissionResolved":
      return { kind, requestId: id(v.requestId), decision: decision(v.decision) };
    case "inputRequested":
      return {
        kind,
        requestId: id(v.requestId),
        prompt: text(v.prompt),
        choices: list(v.choices, text),
      };
    case "inputResolved":
      return { kind, requestId: id(v.requestId) };
    case "completed":
      return {
        kind,
        reason: oneOf(
          v.reason,
          "endTurn",
          "cancelled",
          "maxTokens",
          "maxTurnRequests",
          "refusal",
          "error",
        ),
      };
    case "failed":
      return { kind, error: errorCode(v.error) };
  }
}

function sessionEvent(value: unknown): SessionEvent {
  const v = fields(value);
  const kind = oneOf(v.kind, "ready", "turn", "error");
  switch (kind) {
    case "turn":
      return { kind, turn: turnRef(v.turn), update: update(v.update) };
    case "ready":
      return {
        kind,
        capabilities: capabilities(v.capabilities),
        model: v.model == null ? null : readySelection(v.model),
      };
    case "error":
      return { kind, error: errorCode(v.error) };
  }
}

export function decodeEventFrame(value: unknown): EventFrame {
  const v = fields(value);
  return {
    protocolVersion: version(v.protocolVersion),
    scope: decodeSessionScope(v.scope),
    sequence: ordinal(v.sequence),
    event: sessionEvent(v.event),
  };
}

export function isNextLiveEvent(frame: EventFrame, current: SessionScope, after: number): boolean {
  return isSameSession(frame.scope, current) && frame.sequence === after + 1;
}

function decodeActiveTurnSnapshot(value: unknown): ActiveTurnSnapshot {
  const v = fields(value);
  return {
    turn: turnRef(v.turn),
    state: oneOf(v.state, "awaitingAck", "running", "cancelling"),
  };
}

export function decodeHostSessionSnapshot(value: unknown): HostSessionSnapshot {
  const v = fields(value);
  return {
    protocolVersion: version(v.protocolVersion),
    scope: decodeSessionScope(v.scope),
    sequence: uint(v.sequence),
    capabilities: capabilities(v.capabilities),
    model: v.model == null ? null : readySelection(v.model),
    activeTurn: v.activeTurn == null ? null : decodeActiveTurnSnapshot(v.activeTurn),
  };
}
