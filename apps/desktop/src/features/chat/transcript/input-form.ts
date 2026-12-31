import type {
  PermissionDecision,
  RequestId,
  SessionScope,
  TurnRef,
} from "../../../bindings/bindings";
import type { ChatReply } from "../session-contract";

export type InputFieldSpec = {
  readonly id: string;
  readonly label: string;
  readonly kind: "choice" | "text";
  readonly required?: boolean | undefined;
  readonly placeholder?: string | undefined;
  readonly choices?: readonly string[] | undefined;
};

export type InputSubmissionResult = {
  readonly ok: boolean;
  readonly answer: string;
  readonly errors: Readonly<Record<string, string>>;
};

export function buildDefaultInputFields(choices: readonly string[]): readonly InputFieldSpec[] {
  if (choices.length > 0) {
    return [
      {
        id: "choice",
        label: "Choose an option",
        kind: "choice",
        required: false,
        choices,
      },
      {
        id: "detail",
        label: "Additional details (optional)",
        kind: "text",
        required: false,
        placeholder: "Add context or enter a custom answer",
      },
    ];
  }
  return [
    {
      id: "answer",
      label: "Your response",
      kind: "text",
      required: true,
      placeholder: "Enter your answer",
    },
  ];
}

/**
 * Validates user-supplied input fields and serializes a deterministic answer string.
 * In default choice-plus-detail mode, picking a choice with no detail returns the exact choice text.
 */
export function evaluateInputSubmission(
  fields: readonly InputFieldSpec[],
  values: Readonly<Record<string, string>>,
): InputSubmissionResult {
  const first = fields[0];
  const second = fields[1];

  if (
    fields.length === 2 &&
    first?.id === "choice" &&
    first.kind === "choice" &&
    !first.required &&
    second?.id === "detail" &&
    second.kind === "text" &&
    !second.required
  ) {
    const choice = values.choice ?? "";
    const detail = (values.detail ?? "").trim();
    if (choice.length === 0 && detail.length === 0) {
      return {
        ok: false,
        answer: "",
        errors: { choice: "Select an option or enter a custom answer." },
      };
    }
    if (choice.length > 0 && detail.length > 0) {
      return { ok: true, answer: `${choice}\n${detail}`, errors: {} };
    }
    return { ok: true, answer: choice.length > 0 ? choice : detail, errors: {} };
  }

  if (fields.length === 1 && first?.kind === "text") {
    const answer = (values[first.id] ?? "").trim();
    if (first.required && answer.length === 0) {
      return { ok: false, answer: "", errors: { [first.id]: `${first.label} is required.` } };
    }
    return { ok: true, answer, errors: {} };
  }

  const errors: Record<string, string> = {};
  const lines: string[] = [];

  for (const field of fields) {
    const rawValue = values[field.id] ?? "";
    const value = field.kind === "choice" ? rawValue : rawValue.trim();
    if (field.required && value.length === 0) {
      errors[field.id] = `${field.label} is required.`;
      continue;
    }
    if (value.length > 0) {
      lines.push(`${field.label}: ${value}`);
    }
  }

  if (Object.keys(errors).length > 0) {
    return { ok: false, answer: "", errors };
  }
  if (lines.length === 0 && first) {
    return { ok: false, answer: "", errors: { [first.id]: "Provide at least one response." } };
  }
  return { ok: true, answer: lines.join("\n"), errors: {} };
}

export function createScopedPermissionReply(
  scope: SessionScope,
  turn: TurnRef,
  requestId: RequestId,
  decision: PermissionDecision,
): ChatReply {
  return {
    scope,
    command: {
      kind: "permission",
      turn,
      requestId,
      decision,
    },
  };
}

export function createScopedInputReply(
  scope: SessionScope,
  turn: TurnRef,
  requestId: RequestId,
  answer: string,
): ChatReply {
  return {
    scope,
    command: {
      kind: "input",
      turn,
      requestId,
      answer,
    },
  };
}
