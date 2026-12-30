import { MessageSquareCode } from "lucide-react";
import { type FormEvent, useId, useRef, useState } from "react";
import type { TurnRef, TurnUpdate } from "../../../bindings/bindings";
import { cn } from "../../../design-system/cn";
import { Button, FieldError, SecuritySurface } from "../../../design-system/primitives";
import type { ChatDensity } from "../conversation-types";
import { type ChatView, matchesPendingReply } from "../session-contract";
import {
  buildDefaultInputFields,
  createScopedInputReply,
  evaluateInputSubmission,
  type InputFieldSpec,
} from "./input-form";
import { formatHostLabel } from "./transcript-projection";

export type LiveInputCardProps = {
  readonly view: ChatView;
  readonly turn: TurnRef;
  readonly request: Extract<TurnUpdate, { kind: "inputRequested" }>;
  readonly fields?: readonly InputFieldSpec[] | undefined;
  readonly actionable: boolean;
  readonly invalidReason?: string | null | undefined;
  readonly density?: ChatDensity | undefined;
  readonly onActionComplete?: (() => void) | undefined;
};

const CARD_PADDING: Readonly<Record<ChatDensity, string>> = {
  compact: "gap-2 p-2.5",
  comfortable: "gap-3 p-3.5",
};

/** Theme-locked card for single-choice and multi-field agent input requests. */
export function LiveInputCard({
  view,
  turn,
  request,
  fields,
  actionable,
  invalidReason,
  density = "comfortable",
  onActionComplete,
}: LiveInputCardProps) {
  const titleId = useId();
  const baseId = useId();
  const emittedRef = useRef(false);
  const fieldRefs = useRef<Map<string, HTMLElement>>(new Map());
  const [values, setValues] = useState<Readonly<Record<string, string>>>({});
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({});
  const [submitted, setSubmitted] = useState(false);

  const resolvedFields = fields ?? buildDefaultInputFields(request.choices);
  const canAct = actionable && !submitted;

  const setFieldValue = (fieldId: string, nextValue: string) => {
    setValues((prev) => ({ ...prev, [fieldId]: nextValue }));
    setErrors((prev) => {
      if (prev[fieldId] === undefined) return prev;
      const copy: Record<string, string> = { ...prev };
      delete copy[fieldId];
      return copy;
    });
  };

  const registerFieldRef = (fieldId: string, node: HTMLElement | null) => {
    if (node) fieldRefs.current.set(fieldId, node);
    else fieldRefs.current.delete(fieldId);
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canAct || emittedRef.current) return;

    const result = evaluateInputSubmission(resolvedFields, values);
    if (!result.ok) {
      setErrors(result.errors);
      const firstInvalid = resolvedFields.find((field) => result.errors[field.id] !== undefined);
      if (firstInvalid) {
        fieldRefs.current.get(firstInvalid.id)?.focus();
      }
      return;
    }

    const reply = createScopedInputReply(view.scope, turn, request.requestId, result.answer);
    if (!matchesPendingReply(view, reply)) return;
    emittedRef.current = true;
    setSubmitted(true);
    setErrors({});
    view.onReply(reply);
    onActionComplete?.();
  };

  const statusNote = submitted
    ? "Response submitted."
    : !actionable
      ? (invalidReason ?? "This input request is no longer actionable.")
      : null;

  return (
    <SecuritySurface>
      <section
        role="region"
        aria-labelledby={titleId}
        data-transcript-input-prompt={request.requestId}
        data-transcript-actionable={canAct ? "true" : "false"}
        className={cn(
          "@container flex max-h-full min-h-0 flex-col rounded-lg border border-line shadow-xs",
          CARD_PADDING[density],
        )}
      >
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <MessageSquareCode aria-hidden className="size-4 shrink-0 text-info" />
          <h3 id={titleId} className="m-0 min-w-0 flex-1 text-sm font-semibold text-fg">
            Input required
          </h3>
          <span className="shrink-0 rounded-sm border border-line-subtle bg-elevated px-1.5 py-0.5 text-xs font-medium text-fg-muted">
            Scoped
          </span>
        </div>

        <form noValidate onSubmit={handleSubmit} className="flex min-h-0 flex-1 flex-col gap-2.5">
          <div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto overscroll-contain py-0.5 [scrollbar-width:thin]">
            <dl className="m-0 grid grid-cols-1 gap-x-3 gap-y-0.5 text-xs @sm:grid-cols-[auto_minmax(0,1fr)] @sm:gap-y-1">
              <dt className="text-fg-muted">Context</dt>
              <dd className="m-0 min-w-0 [overflow-wrap:anywhere] font-mono text-fg-muted">
                {formatHostLabel(view.scope.host)} · {view.scope.worktreeId} ·{" "}
                {view.scope.providerId} profile #{view.scope.profileId} · {view.scope.sessionId} (
                {view.scope.attemptId})
              </dd>
              <dt className="text-fg-muted">Request</dt>
              <dd className="m-0 min-w-0 [overflow-wrap:anywhere] font-mono text-fg-muted">
                {turn.turnId}/{turn.submissionId} · {request.requestId}
              </dd>
            </dl>

            <p className="m-0 break-words text-sm font-medium text-fg">{request.prompt}</p>

            {resolvedFields.map((field) => {
              const fieldError = errors[field.id];
              const errorId = `${baseId}-${field.id}-err`;
              const inputId = `${baseId}-${field.id}`;

              if (field.kind === "choice") {
                const counts = new Map<string, number>();
                const legendId = `${inputId}-legend`;
                return (
                  <fieldset
                    key={field.id}
                    aria-invalid={fieldError !== undefined || undefined}
                    aria-describedby={fieldError !== undefined ? errorId : undefined}
                    disabled={!canAct}
                    className="m-0 flex min-w-0 flex-col gap-1.5 border-0 p-0"
                  >
                    <legend id={legendId} className="mb-1 text-xs font-medium text-fg">
                      {field.label}
                      {field.required ? <span className="ml-1 text-error">*</span> : null}
                    </legend>
                    <div
                      role="radiogroup"
                      aria-labelledby={legendId}
                      aria-required={field.required ? "true" : undefined}
                      className="flex flex-col gap-1"
                    >
                      {(field.choices ?? []).map((choice, idx) => {
                        const seen = (counts.get(choice) ?? 0) + 1;
                        counts.set(choice, seen);
                        const choiceKey = JSON.stringify([field.id, choice, seen]);
                        const checked = values[field.id] === choice;
                        return (
                          <label
                            key={choiceKey}
                            className="flex cursor-pointer items-center gap-2 rounded-sm border border-line-subtle bg-canvas px-2.5 py-1.5 text-xs text-fg has-[:checked]:border-accent has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-focus-ring has-[:focus-visible]:ring-inset"
                          >
                            <input
                              ref={
                                idx === 0 ? (node) => registerFieldRef(field.id, node) : undefined
                              }
                              type="radio"
                              name={inputId}
                              value={choice}
                              checked={checked}
                              required={field.required || undefined}
                              data-transcript-input-choice={choice}
                              onChange={() => setFieldValue(field.id, choice)}
                              className="shrink-0 outline-none"
                            />
                            <span className="min-w-0 break-words">{choice}</span>
                          </label>
                        );
                      })}
                    </div>
                    <FieldError id={errorId} message={fieldError} />
                  </fieldset>
                );
              }

              return (
                <div key={field.id} className="flex min-w-0 flex-col gap-1">
                  <label htmlFor={inputId} className="text-xs font-medium text-fg">
                    {field.label}
                    {field.required ? <span className="ml-1 text-error">*</span> : null}
                  </label>
                  <input
                    ref={(node) => registerFieldRef(field.id, node)}
                    id={inputId}
                    type="text"
                    disabled={!canAct}
                    required={field.required || undefined}
                    data-transcript-input-field={field.id}
                    placeholder={field.placeholder}
                    value={values[field.id] ?? ""}
                    aria-required={field.required ? "true" : undefined}
                    aria-invalid={fieldError !== undefined || undefined}
                    aria-describedby={fieldError !== undefined ? errorId : undefined}
                    onChange={(event) => setFieldValue(field.id, event.target.value)}
                    className="w-full min-w-0 rounded-sm border border-line-input bg-canvas px-2.5 py-1.5 text-xs text-fg placeholder:text-fg-muted outline-none focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-inset disabled:opacity-50"
                  />
                  <FieldError id={errorId} message={fieldError} />
                </div>
              );
            })}

            {statusNote !== null ? (
              <p
                role="status"
                data-transcript-invalid-notice
                className="m-0 rounded-sm border border-line-subtle bg-elevated px-2.5 py-1.5 text-xs text-fg-muted"
              >
                {statusNote}
              </p>
            ) : null}
          </div>

          <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-line-subtle pt-2">
            <Button
              type="submit"
              variant="default"
              size="sm"
              data-transcript-input-submit
              disabled={!canAct}
            >
              Submit response
            </Button>
          </div>
        </form>
      </section>
    </SecuritySurface>
  );
}
