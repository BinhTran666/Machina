# Machina UI style guide

Clean-room design rules for Machina's desktop interface. Canonical tokens live in [tokens.css](../apps/desktop/src/design-system/tokens.css). Reusable primitives live in [primitives](../apps/desktop/src/design-system/primitives/index.ts).

## Core principles

- **Quiet chrome, clear state:** neutral surfaces frame diffs, code, Markdown, and chat. Reserve saturated color for focus rings, active primary actions, approvals, destructive operations, and Git/ACP states.
- **Tokens only:** never write raw hex colors or palette utilities (`bg-blue-500`, `text-white`) in component files. Use semantic tokens (`bg-canvas`, `bg-surface`, `bg-elevated`, `text-fg`, `text-fg-muted`, `border-line`, `border-line-subtle`, `bg-accent`, `text-accent-fg`, `bg-error`, `text-error-fg`, `ring-focus-ring`). Use `color-mix()` against existing tokens for tints so light, dark, and high-contrast themes stay synchronized.
- **Three elevation tiers:** (1) 1px hairline border (`border-line-subtle` or `border-line`), (2) `shadow-xs` with a hairline border for lifted cards/controls, (3) `shadow-floating` for overlays escaping the workspace surface.
- **Themes and density:** verify every primitive and surface visually across the three canonical polarity baselines — `slate-dark` (`dark`), `editorial-light` (`light`), and `high-contrast` — plus `compact` and `comfortable` density where rows or spacing apply. Additional palettes live as per-theme JSON files in [themes](../apps/desktop/src/design-system/themes/) and are verified by automated token and contrast unit tests so visual fixture checks stay O(1) as themes scale.

## Component conventions

- Wrap headless behavior with `radix-ui` primitives rather than reimplementing focus traps, roving tabindex, or ARIA roles.
- Merge classes with [cn.ts](../apps/desktop/src/design-system/cn.ts), passing caller `className` last. Use `class-variance-authority` (`cva`) for multi-variant primitives.
- Keep `data-slot="<name>"` on primitive root elements.
- Use React 19 plain `ref` props instead of `forwardRef`.
- Icons come from `lucide-react`, default `size-4`, inheriting parent text color.
- **Buttons:** `default` = single affirmative action; `secondary` = lower-emphasis sibling; `outline` = toolbar/standalone; `ghost` = icon controls and quiet back-out actions (Cancel, Dismiss, Close); `destructive` = irreversible actions only (never Cancel); `link` = inline text actions.
- **Security surfaces:** every trust, repository-approval, ACP-permission, or destructive confirmation UI wraps its root in [SecuritySurface](../apps/desktop/src/design-system/primitives/SecuritySurface.tsx) so user or plugin themes cannot restyle or disguise it.
- **Scroll containment & focus rings:** every scrollable panel declares explicit overflow ownership. Inside clipped scroll regions, use inset focus rings (`focus-visible:ring-inset`) so keyboard outlines never clip against container edges.
- **Composite panes & neighbor fixtures:** components that sit beside or dock onto other rows (composers, review queue docks, toolbars) get a surroundings fixture showing neighbors together across narrow (`320px`), medium (`390px`), and wide (`720px`) widths in `dark`, `light`, and `high-contrast`.
- **Native preview airspace:** the Browser tab hosts a native child webview (`Window::add_child`). Test dialogs, popovers, menus, tooltips, and toasts against preview stacking and hide/yield behavior in the native shell.

## UX and copy rules

- **Do not overclaim:** use neutral process wording while work is pending. Reserve result verbs (`verified`, `skipped`, `deleted`, `protected`) for confirmed outcomes.
- **Keep back-out paths quiet:** Cancel, Close, and Dismiss stay `ghost` with no destructive color and no shortcut chip. `Esc` backs out.
- **Loading feedback:** disable submit immediately. Avoid flashing spinners for sub-200 ms local work ([DelayedLoadingStatus](../apps/desktop/src/design-system/primitives/DelayedLoadingStatus.tsx)); keep a still-working state under `prefers-reduced-motion` ([LoadingSpinner](../apps/desktop/src/design-system/primitives/LoadingSpinner.tsx)).
- **Motion & layout stability:** use the canonical motion tokens in [tokens.css](../apps/desktop/src/design-system/tokens.css) (`--motion-ease-out` via `ease-out`, `--duration-press`, `--duration-fast`, `--duration-overlay`). Keep 100+/day keyboard actions instant (no animation), give pressable buttons subtle `:active` feedback (`active:scale-[0.97] motion-reduce:active:scale-100`), avoid width shifts when toggling button labels (e.g., `Copy`/`Copied`), and apply `tabular-nums` to updating counters, timestamps, and durations.
- **Cross-platform shortcuts:** never hardcode `e.metaKey`. Use [platform-keys.ts](../apps/desktop/src/design-system/platform-keys.ts) and [ShortcutKeyCombo](../apps/desktop/src/design-system/primitives/ShortcutKeyCombo.tsx) (`⌘`/`⇧` on macOS, `Ctrl+`/`Shift+` on Windows/Linux).
- **Form errors:** keep submit clickable and display inline validation beneath the field with [FieldError](../apps/desktop/src/design-system/primitives/FieldError.tsx).
- **File hygiene:** keep `.ts` files under 300 lines and `.tsx` files under 400 lines (800 for tests). Name modules after what they own—no `utils`, `helpers`, or `misc`. Avoid arbitrary `px`/`rem`/`em` font sizes, softened foregrounds (`text-fg/N`), and weakened focus rings (`ring-focus-ring/N`) ([boundaries.mjs](../scripts/boundaries.mjs)). See [testing.md](testing.md) for test anti-patterns.

## Visual review rubric (for screenshots & reviewer subagents)

When inspecting a rendered fixture or side-by-side comparison PNG, output:

1. **Top fixes:** up to 3 concrete issues that most hurt clarity, parity, or usability.
2. **Comparison table** (every row marked `MATCH`, `INTENTIONAL DIFF`, or `FIX`):
   - Overall layout and pane proportions
   - Key controls and affordances (missing or competing actions)
   - Visual hierarchy, spacing, density, and elevation tier
   - Typography, wrapping, clipping, and overflow (including narrow widths)
   - Theme tokens, contrast, focus ring visibility, and status states
   - Empty, loading, error, and recovery states (when applicable)
3. **Keyboard & speed check:** default focus, `Enter`/`Esc` behavior, icon-button labels/tooltips, and no unnecessary intermediate clicks.
4. **Verdict:** `PASS` only when zero rows are `FIX`. Any `FIX` requires edit → rebuild/re-shot → re-view.
