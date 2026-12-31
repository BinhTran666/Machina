# Desktop

Keep visual tokens in `src/design-system/tokens.css`, shared primitives in `src/design-system/primitives/`, and feature behavior under its owning directory in `src/features/`. Access sibling features only through their public `index.ts`. Keep `src/picker/` isolated from Tauri, trusted modules, and fixtures. Generated bindings in `src/bindings/bindings.ts` have a single Rust owner.

Follow [docs/styleguide.md](../../docs/styleguide.md) for tokens, elevation, `SecuritySurface` (required for trust, approval, and destructive prompts), button roles, copy discipline, and platform shortcuts. Design-system and React hook rules are enforced by `oxlint` (`oxlint.design-system.json`) and [boundaries.mjs](../../scripts/boundaries.mjs) (no raw colors, no production `*.fixture` imports, no `utils`/`helpers`/`misc` names, `.ts` ≤ 300 lines, `.tsx` ≤ 400 lines).

## Component fixture & visual review loop

Every presentational component gets a sibling `*.fixture.tsx` built with `defineFixture` from `src/component-fixtures/define-fixture.ts`. Cover meaningful states (variants, sizes, focus, disabled, empty, error, narrow widths) and use `interact(frame)` for open overlays/focus rings. For composite panes (composer, review dock, toolbar stacks), maintain a surroundings fixture rendering neighboring rows together.

For visible changes, review the smallest set that demonstrates the change. Behavior-only edits without visual impact need automated tests and no screenshots.

1. Choose one exact seeded fixture ID from `just fixtures-list`. Run `just fixtures-shot "<id>" dark` headlessly, substituting the affected theme for a theme-specific change. For a reference comparison use `just fixtures-compare "<id>" "<reference>" dark`. Never take desktop focus.
2. Inspect that PNG. Add a state, width, density or theme only for a distinct risk, an explicit acceptance criterion or a failing check. For shared palette or contrast changes inspect the affected baselines on a representative fixture. Avoid repeating the whole matrix. Keep automated theme and accessibility coverage.
3. For non-trivial visual changes, ask a fresh read-only reviewer subagent to inspect the selected evidence against the Visual Review Rubric in [docs/styleguide.md](../../docs/styleguide.md#visual-review-rubric-for-screenshots--reviewer-subagents) and return `MATCH` / `INTENTIONAL DIFF` / `FIX` rows.
4. Recheck only corrected cases and directly affected neighbors. Reuse evidence for unchanged visuals across review rounds. Report what you actually inspected.

After a native build, `just smoke-windows` checks the Windows shell diagnostic, platform and protocol version only. For IPC, permissions, focus transfer, DPI, IME or child-webview layering, exercise the affected behavior in a native test or shell that actually mounts it. Report any untested behavior. Headless Chromium cannot establish native coverage.

## Desktop tests

Write all desktop tests in strict TypeScript under `apps/desktop/tests/` (mirroring `src/` structure)—keep `src/` free of test runners and helpers (sibling `*.fixture.tsx` visual fixtures stay co-located in `src/`), never add `*.test.mjs` files, and never spin up `vite.createServer` or `ssrLoadModule` inside unit tests:

- **Unit tests (Vitest):** `tests/unit/**/*.test.{ts,tsx}` using static typed imports (`import { describe, expect, it } from "vitest"`). Do not mix browser specs into Vitest or add a DOM simulation dependency unless a real test needs one.
- **Browser interaction tests (Playwright Test, headless):** `tests/e2e/**/*.spec.{ts,tsx}` importing `{ expect, test }` from `tests/support/fixture-page.ts` against `*.fixture.tsx` fixtures. Verify real visible behavior, focus, scrolling, and clipping rather than CSS class strings.
- **Browser-test helpers:** place Playwright-only helper modules under `tests/support/` so they stay out of `src/` and production `tsconfig.json` while remaining strictly checked by `tsconfig.test.json`.

Run `just test-desktop` for test type-checking (`tsconfig.test.json`), Vitest unit tests and headless Playwright browser specs. Use `just test-desktop-unit` or `just test-desktop-e2e` for focused runs, and `just test-desktop-browsers` for explicit local Chromium installation. See [docs/testing.md](../../docs/testing.md) for browser overrides (`MACHINA_FIXTURES_BROWSER`), CI expectations and bundle isolation.
