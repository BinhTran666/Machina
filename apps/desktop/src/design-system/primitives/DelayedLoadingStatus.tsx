import { useEffect, useState } from "react";
import { cn } from "../cn";
import { LoadingSpinner } from "./LoadingSpinner";

export type DelayedLoadingStatusProps = {
  active: boolean;
  label: string;
  /** Delay before revealing spinner so fast local actions do not flicker. */
  delayMs?: number;
  className?: string;
};

function DelayedGate({
  label,
  delayMs,
  className,
}: {
  label: string;
  delayMs: number;
  className?: string | undefined;
}) {
  const [visible, setVisible] = useState(delayMs <= 0);
  useEffect(() => {
    if (delayMs <= 0) return;
    const timer = setTimeout(() => setVisible(true), delayMs);
    return () => clearTimeout(timer);
  }, [delayMs]);

  if (delayMs > 0 && !visible) return null;
  return (
    <div
      data-slot="delayed-loading-status"
      aria-live="polite"
      className={cn("inline-flex items-center gap-2 text-xs text-fg-muted", className)}
    >
      <LoadingSpinner label={label} />
      <span>{label}</span>
    </div>
  );
}

export function DelayedLoadingStatus({
  active,
  label,
  delayMs = 200,
  className,
}: DelayedLoadingStatusProps) {
  if (!active) return null;
  return <DelayedGate label={label} delayMs={delayMs} className={className} />;
}
