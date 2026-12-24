# Desktop

Keep visual tokens in `src/design-system/tokens.css`, shared primitives in `src/design-system/primitives/`, and feature behavior under its owning directory in `src/features/`. Access sibling features only through their public `index.ts`. Keep `src/picker/` isolated from Tauri, trusted modules, and fixtures. Generated bindings in `src/bindings/bindings.ts` have a single Rust owner.

Follow [docs/styleguide.md](../../docs/styleguide.md) for tokens, elevation, `SecuritySurface` (required for trust, approval, and destructive prompts), button roles, copy discipline, and platform shortcuts. Design-system and React hook rules are enforced by `oxlint` (`oxlint.design-system.json`) and [boundaries.mjs](../../scripts/boundaries.mjs) (no raw colors, no production `*.fixture` imports, no `utils`/`helpers`/`misc` names, `.ts` ≤ 300 lines, `.tsx` ≤ 400 lines).

## Component fixture & visual review loop

Every presentational component gets a sibling `*.fixture.tsx` built with `defineFixture` from `src/component-fixtures/define-fixture.ts`. Cover meaningful states (variants, sizes, focus, disabled, empty, error, narrow widths) and use `interact(frame)` for open overlays/focus rings. For composite panes (composer, review dock, toolbar stacks), maintain a surroundings fixture rendering neighboring rows together.

After changing a UI component or token:

1. Run `just fixtures-shot <id|glob> --theme both` (or `just fixtures-compare <machina-id> <ref-png-or-id> --theme both` against a local reference under `.local/fixtures/refs/` or `.local/orca-ref/`). All captures run headless—never open windows or steal desktop focus.
2. Open the resulting PNG(s) with your image viewer tool (or use the `machina-component-fixtures` stdio MCP server defined in `.mcp.json`).
3. For non-trivial UI work, ask a fresh read-only reviewer subagent to inspect the screenshot against the Visual Review Rubric in [docs/styleguide.md](../../docs/styleguide.md#visual-review-rubric-for-screenshots--reviewer-subagents) and return `MATCH` / `INTENTIONAL DIFF` / `FIX` rows.
4. Fix any `FIX` item, re-capture, and re-view until clean.

Verify UI changes in the native shell (`just smoke-windows` or native Tauri run) when they depend on IPC, permissions, focus transfer, DPI scaling, IME, or child-webview layering. Headless Chromium screenshots cannot prove native behavior.
