import { Loader2 } from "lucide-react";
import { cn } from "../cn";

export type LoadingSpinnerProps = {
  label?: string;
  className?: string;
};

/** Spinner that degrades to a still working glyph when prefers-reduced-motion is active. */
export function LoadingSpinner({ label = "Loading…", className }: LoadingSpinnerProps) {
  return (
    <span
      data-slot="loading-spinner"
      role="status"
      aria-label={label}
      className={cn("inline-flex shrink-0 items-center text-fg-muted", className)}
    >
      <Loader2 aria-hidden className="size-4 animate-spin motion-reduce:hidden" />
      <span
        aria-hidden
        className="hidden items-center gap-0.5 font-mono text-xs leading-none motion-reduce:inline-flex"
      >
        <span className="size-1 rounded-full bg-current" />
        <span className="size-1 rounded-full bg-current opacity-70" />
        <span className="size-1 rounded-full bg-current opacity-40" />
      </span>
    </span>
  );
}
