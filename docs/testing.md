# Testing guidelines and anti-patterns

Machina uses test-first development for security boundaries, wire contracts and compatibility fixtures, persistence and migrations, review-anchor and delivery state machines, cross-platform paths, and core UI interaction states. Every test should fail when its behavior is reverted, hardcode expected values, run at the cheapest owning layer, and match the size of the change.

## Desktop TypeScript tests

Run the full desktop suite (typecheck, unit tests and headless browser specs) with one command:

```sh
just test-desktop
```

Focused commands:

| Scope | Command | Notes |
| --- | --- | --- |
| Test typecheck | `corepack pnpm --filter @machina/desktop run test:types` | Runs `tsc -p tsconfig.test.json --noEmit` with strict flags intact. |
| Unit tests (Vitest) | `just test-desktop-unit` | Runs `tests/unit/**/*.test.{ts,tsx}`. Filter with `corepack pnpm --filter @machina/desktop run test:unit <path>`. |
| Browser specs (Playwright) | `just test-desktop-e2e` | Runs `tests/e2e/**/*.spec.{ts,tsx}` headless. Filter with `corepack pnpm --filter @machina/desktop run test:e2e <path>`. |
| Local Chromium install | `just test-desktop-browsers` | Downloads the pinned Playwright Chromium binary on demand. |

### Offline desktop and daemon integration

Run this additional headless test from the repository root after setup. It requires native builds, so it has a separate Playwright configuration. Use the default Cargo target directory or set `CARGO_TARGET_DIR` to an absolute path.

```sh
cargo build --locked -p machina-daemon
cargo build --locked -p machina-desktop-tauri --example offline_route
corepack pnpm --filter @machina/desktop exec playwright test -c tests/native/playwright.config.ts
```

Chromium mounts the production entry. A test bridge forwards agent commands through Tauri's mock runtime to the authenticated daemon and an offline ACP peer. Check that the desktop renders both replies and reconnects after reloads, and that the peer receives each prompt exactly once. This test does not exercise a native WebView, a live account or recovery after the daemon exits.

### Browser setup and resolution

- `just setup` and `package.json` scripts never download browsers automatically. Run `just test-desktop-browsers` explicitly when setting up a machine for Playwright E2E runs.
- Every Playwright run executes headless so agent checks never open windows or steal desktop focus. Artifacts go under `.local/playwright/`.
- Set `MACHINA_FIXTURES_BROWSER=<path>` to override the browser binary. Missing override paths fail immediately with an actionable error instead of falling back silently.
- When `MACHINA_FIXTURES_BROWSER` is unset, Playwright prefers its managed Chromium binary. Outside CI it falls back to installed Chrome or Edge with a concise notice if managed Chromium is absent; in CI, missing managed Chromium fails with instructions to run `corepack pnpm --filter @machina/desktop exec playwright install chromium`.
- `playwright-core` stays in the root manifest for headless component fixture captures (`just fixtures-list`, `just fixtures-shot`).

### Verification, CI and platform boundaries

- `just check` and `just verify` run test type-checking in `web` and Vitest + Playwright in `desktop-tests`. [Scoped verification](development.md#choosing-checks) includes both for desktop behavior and shared IPC changes. CSS alone runs `web` and needs focused visual review.
- `just check-diff` caches `web` and `desktop-tests` against `apps/desktop/src`, `apps/desktop/tests`, desktop test/build configs, manifests, `scripts/fixtures/`, Node version and browser/CI environment variables (`MACHINA_FIXTURES_BROWSER`, `PLAYWRIGHT_BROWSERS_PATH`, `LOCALAPPDATA`, `PROGRAMFILES`, `PROGRAMFILES(X86)`, `CI`), including gitignored files. (`policy` also hashes `apps/desktop/src` and `apps/desktop/tests`.)
- CI runs `just setup`, installs Playwright's Chromium (`playwright install-deps chromium` on Linux, then `just test-desktop-browsers` on all OSes), and runs `just verify` on Node 24 (`ubuntu-24.04`, `windows-2025`, `macos-26`).
- Native CI runs on Windows, macOS and Linux do not prove the WSL execution path, native WebView2/WebKit rendering, DPI scaling, IME or focus transfer. Verify those behaviors in the native shell (`just smoke-windows` or native Tauri runs).

### Production bundle isolation

- `apps/desktop/tsconfig.json` includes only `src` (which contains no test runners or test helpers), keeping Vitest, Playwright and Node types out of production compilation. `apps/desktop/tsconfig.test.json` extends it with strict flags intact to type-check `src`, `tests` and desktop test configs.
- `apps/desktop/vite.config.ts` bundles only the app entry; component fixtures load only through `apps/desktop/vite.fixtures.config.ts`, and `oxlint` plus [boundaries.mts](../scripts/boundaries.mts) reject production imports of `*.fixture.*`.

## Anti-patterns to avoid

- **Production code as oracle:** `expect(out).toBe(helper(input))` or reimplementing the formula under test.
- **Fake visual or layout proof:** claiming pixel, layout, clipping, or DPI coverage from jsdom/happy-dom, static markup, or Tailwind/`data-slot` class strings. Use [component fixtures](../apps/desktop/AGENTS.md#component-fixture--visual-review-loop) and native shell smoke checks instead.
- **Testing third-party internals:** asserting Radix focus mechanics, Tailwind merge behavior, or compiler/library guarantees instead of Machina behavior.
- **Mock-only tests:** asserting only mock call arguments or having a mock implement the state transition under test.
- **Empty assertions:** `expect(true)`, lone `toBeDefined()`, `expect(a || b)`, unpinned `toThrow()`, or `not.toHaveBeenCalled()` on unreachable paths.
- **Flaky timing:** real-time `setTimeout` sleeps or polling loops in unit tests. Wait on explicit signals/promises or use fake timers.
- **Constant and inventory snapshots:** copying manifests, export lists, copy strings, or exact registry counts that break on harmless edits without guarding a contract.
- **Private state reach-in:** adding `*ForTests()` exports, test-only production branches, or reading private fields.
- **Over-broad duplication:** re-testing the exact same contract redundantly at every layer or with Cartesian `it.each` matrices.
