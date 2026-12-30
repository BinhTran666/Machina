import { describe, expect, it } from "vitest";
import fixture from "../../../../../../../tests/compatibility/agent-sessions-v1.json";
import type { SessionScope, TurnRef, TurnUpdate } from "../../../../../src/bindings/bindings";
import { capabilities, decodeSessionScope } from "../../../../../src/features/chat/session-codec";
import {
  type ChatView,
  matchesPendingReply,
} from "../../../../../src/features/chat/session-contract";
import { decodeEventFrame } from "../../../../../src/features/chat/session-frames";
import {
  buildDefaultInputFields,
  createScopedInputReply,
  createScopedPermissionReply,
  evaluateInputSubmission,
  type InputFieldSpec,
} from "../../../../../src/features/chat/transcript/input-form";

const UBUNTU = decodeSessionScope(fixture.rich.scope);
const WINDOWS = decodeSessionScope(fixture.minimal.scope);

function decodeTurnAndRequest(
  scope: SessionScope,
  rawUpdate: unknown,
): {
  readonly turn: TurnRef;
  readonly request: Extract<TurnUpdate, { kind: "permissionRequested" | "inputRequested" }>;
} {
  const frame = decodeEventFrame({
    protocolVersion: fixture.protocolVersion,
    scope,
    sequence: 1,
    event: {
      kind: "turn",
      turn: { turnId: "t1", submissionId: "s1" },
      update: rawUpdate,
    },
  });
  if (
    frame.event.kind !== "turn" ||
    (frame.event.update.kind !== "permissionRequested" &&
      frame.event.update.kind !== "inputRequested")
  ) {
    throw new Error("Expected request update");
  }
  return { turn: frame.event.turn, request: frame.event.update };
}

describe("input-form and scoped reply invariants", () => {
  it("builds default fields and returns exact choice string when detail is empty", () => {
    const choiceFields = buildDefaultInputFields(["Short", "Long"]);
    expect(choiceFields.map((f) => f.id)).toEqual(["choice", "detail"]);

    expect(evaluateInputSubmission(choiceFields, { choice: "Short", detail: "" })).toEqual({
      ok: true,
      answer: "Short",
      errors: {},
    });
    expect(
      evaluateInputSubmission(choiceFields, { choice: "Short", detail: "focus on diff" }),
    ).toEqual({
      ok: true,
      answer: "Short\nfocus on diff",
      errors: {},
    });
    const blank = evaluateInputSubmission(choiceFields, { choice: "", detail: "   " });
    expect(blank.ok).toBe(false);
    expect(Object.keys(blank.errors).length).toBeGreaterThan(0);

    const textOnlyFields = buildDefaultInputFields([]);
    expect(textOnlyFields.map((f) => f.id)).toEqual(["answer"]);
    expect(evaluateInputSubmission(textOnlyFields, { answer: "  " }).ok).toBe(false);
    expect(evaluateInputSubmission(textOnlyFields, { answer: "Use strict mode" })).toEqual({
      ok: true,
      answer: "Use strict mode",
      errors: {},
    });
  });

  it("validates required multi-field input forms and serializes deterministic answers", () => {
    const fields: readonly InputFieldSpec[] = [
      {
        id: "scope",
        label: "Scope",
        kind: "choice",
        required: true,
        choices: ["Worktree", "File"],
      },
      { id: "target", label: "Target path", kind: "text", required: true },
      { id: "note", label: "Reason", kind: "text", required: false },
    ];

    const missing = evaluateInputSubmission(fields, { scope: "", target: "  ", note: "" });
    expect(missing.ok).toBe(false);
    expect(missing.errors.scope).toBeTruthy();
    expect(missing.errors.target).toBeTruthy();
    expect(missing.errors.note).toBeUndefined();

    const valid = evaluateInputSubmission(fields, {
      scope: "File",
      target: "note.txt",
      note: "keep minimal",
    });
    expect(valid).toEqual({
      ok: true,
      answer: "Scope: File\nTarget path: note.txt\nReason: keep minimal",
      errors: {},
    });

    const paddedChoiceFields = buildDefaultInputFields([" Short ", "Long"]);
    expect(evaluateInputSubmission(paddedChoiceFields, { choice: " Short ", detail: "" })).toEqual({
      ok: true,
      answer: " Short ",
      errors: {},
    });
    expect(
      evaluateInputSubmission(paddedChoiceFields, { choice: " Short ", detail: "  note  " }),
    ).toEqual({
      ok: true,
      answer: " Short \nnote",
      errors: {},
    });
    expect(
      evaluateInputSubmission(fields, {
        scope: " File ",
        target: "  note.txt  ",
        note: "",
      }),
    ).toEqual({
      ok: true,
      answer: "Scope:  File \nTarget path: note.txt",
      errors: {},
    });
  });

  it("creates exact scoped replies and rejects mismatched host, distro, worktree, provider, profile, attempt, turn, request, error, or capability", () => {
    const { turn, request } = decodeTurnAndRequest(UBUNTU, {
      kind: "permissionRequested",
      requestId: "r1",
      toolCallId: "tool1",
      action: "edit",
      target: "note.txt",
    });
    const baseView: ChatView = {
      scope: UBUNTU,
      capabilities: capabilities({ permissions: true, input: true }),
      model: null,
      turns: [],
      draft: "",
      pending: { turn, request },
      error: null,
      onReply: () => {},
    };

    for (const decision of ["allowOnce", "deny", "dismiss"] as const) {
      const reply = createScopedPermissionReply(UBUNTU, turn, request.requestId, decision);
      expect(reply).toEqual({
        scope: UBUNTU,
        command: { kind: "permission", turn, requestId: request.requestId, decision },
      });
      expect(matchesPendingReply(baseView, reply)).toBe(true);
    }

    const inputReq = decodeTurnAndRequest(UBUNTU, {
      kind: "inputRequested",
      requestId: "r2",
      prompt: "Length?",
      choices: ["Short", "Long"],
    });
    const inputView: ChatView = { ...baseView, pending: inputReq };
    const inputReply = createScopedInputReply(
      UBUNTU,
      inputReq.turn,
      inputReq.request.requestId,
      "Short",
    );
    expect(matchesPendingReply(inputView, inputReply)).toBe(true);

    const allowReply = createScopedPermissionReply(UBUNTU, turn, request.requestId, "allowOnce");
    const mismatches: readonly SessionScope[] = [
      WINDOWS,
      decodeSessionScope({ ...UBUNTU, host: { kind: "wsl", distro: "Debian" } }),
      decodeSessionScope({ ...UBUNTU, worktreeId: "oak/a" }),
      decodeSessionScope({ ...UBUNTU, providerId: "other" }),
      decodeSessionScope({ ...UBUNTU, profileId: 8 }),
      decodeSessionScope({ ...UBUNTU, attemptId: "a2" }),
    ];
    for (const scope of mismatches) {
      expect(matchesPendingReply({ ...baseView, scope }, allowReply)).toBe(false);
    }
    expect(matchesPendingReply({ ...baseView, error: "interrupted" }, allowReply)).toBe(false);
    expect(
      matchesPendingReply({ ...baseView, capabilities: capabilities({ input: true }) }, allowReply),
    ).toBe(false);
    expect(
      matchesPendingReply(
        { ...inputView, capabilities: capabilities({ permissions: true }) },
        inputReply,
      ),
    ).toBe(false);
    const otherTurn = decodeTurnAndRequest(UBUNTU, {
      kind: "permissionRequested",
      requestId: "r1",
      toolCallId: "tool1",
      action: "edit",
      target: "note.txt",
    });
    const wrongTurn = decodeEventFrame({
      protocolVersion: fixture.protocolVersion,
      scope: UBUNTU,
      sequence: 1,
      event: {
        kind: "turn",
        turn: { turnId: "t1", submissionId: "s2" },
        update: otherTurn.request,
      },
    });
    if (wrongTurn.event.kind !== "turn") throw new Error("Expected turn");
    expect(
      matchesPendingReply(
        baseView,
        createScopedPermissionReply(UBUNTU, wrongTurn.event.turn, request.requestId, "allowOnce"),
      ),
    ).toBe(false);
    expect(
      matchesPendingReply(
        baseView,
        createScopedPermissionReply(
          UBUNTU,
          turn,
          decodeTurnAndRequest(UBUNTU, {
            kind: "permissionRequested",
            requestId: "r99",
            toolCallId: "tool1",
            action: "edit",
            target: "note.txt",
          }).request.requestId,
          "allowOnce",
        ),
      ),
    ).toBe(false);
  });
});
