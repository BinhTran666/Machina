import { AlertCircle } from "lucide-react";
import { cn } from "../cn";

export type FieldErrorProps = {
  id: string;
  message?: string | undefined;
  className?: string;
};

/** Inline validation message shown below a field while keeping submit clickable. */
export function FieldError({ id, message, className }: FieldErrorProps) {
  if (!message) return null;
  return (
    <p
      id={id}
      data-slot="field-error"
      role="alert"
      className={cn("mt-1.5 flex items-start gap-1.5 text-xs leading-snug text-error", className)}
    >
      <AlertCircle aria-hidden className="mt-0.5 size-3.5 shrink-0" />
      <span className="min-w-0 break-words">{message}</span>
    </p>
  );
}
