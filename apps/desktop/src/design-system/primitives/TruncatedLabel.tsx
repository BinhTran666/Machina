import { useEffect, useRef, useState } from "react";
import { cn } from "../cn";

export type TruncatedLabelProps = {
  text: string;
  className?: string;
};

/** Single-line label that exposes a native title only when visually truncated. */
export function TruncatedLabel({ text, className }: TruncatedLabelProps) {
  const ref = useRef<HTMLSpanElement>(null);
  const [truncated, setTruncated] = useState(false);

  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const measure = () => setTruncated(el.scrollWidth > el.clientWidth);
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [text]);

  return (
    <span
      ref={ref}
      data-slot="truncated-label"
      title={truncated ? text : undefined}
      className={cn("block min-w-0 truncate", className)}
    >
      {text}
    </span>
  );
}
