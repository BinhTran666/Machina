import { Fragment } from "react";
import { cn } from "../cn";
import { isMacPlatform } from "../platform-keys";

export type ShortcutKeyComboProps = {
  keys: readonly [string, ...string[]];
  isMac?: boolean;
  className?: string;
};

function keyedTokens(keys: readonly [string, ...string[]]): { id: string; label: string }[] {
  const counts = new Map<string, number>();
  return keys.map((label) => {
    const count = (counts.get(label) ?? 0) + 1;
    counts.set(label, count);
    return { id: count === 1 ? label : `${label}#${count}`, label };
  });
}

export function ShortcutKeyCombo({
  keys,
  isMac = isMacPlatform(),
  className,
}: ShortcutKeyComboProps) {
  const tokens = keyedTokens(keys);
  return (
    <span
      data-slot="shortcut-key-combo"
      className={cn("inline-flex shrink-0 items-center gap-0.5 text-fg-muted", className)}
    >
      {tokens.map(({ id, label }, index) => (
        <Fragment key={id}>
          {!isMac && index > 0 && (
            <span aria-hidden className="px-0.5 text-xs">
              +
            </span>
          )}
          <kbd className="inline-flex min-w-5 items-center justify-center rounded-sm border border-line-subtle bg-elevated px-1.5 py-0.5 font-mono text-xs leading-none text-fg">
            {label}
          </kbd>
        </Fragment>
      ))}
    </span>
  );
}
