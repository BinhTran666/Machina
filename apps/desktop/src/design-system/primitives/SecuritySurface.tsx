import { Root as SlotRoot } from "radix-ui/slot";
import type { ReactElement } from "react";
import { cn } from "../cn";

export const SECURITY_SURFACE_CLASS = "security-surface";

/** Locks host-owned tokens on approval, trust, and destructive confirmation UI. */
export function SecuritySurface({
  children,
  className,
}: {
  children: ReactElement<{ className?: string }>;
  className?: string;
}) {
  return (
    <SlotRoot data-slot="security-surface" className={cn(SECURITY_SURFACE_CLASS, className)}>
      {children}
    </SlotRoot>
  );
}
