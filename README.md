# Machina

An MIT-licensed desktop workbench for reviewing changes and working with coding agents over the Agent Client Protocol (ACP).

## Current state

Machina is in early development and has no public releases yet.

- **Native startup** runs the [ShellCheck diagnostic](apps/desktop/src/main.tsx). The [Tauri shell](apps/desktop/src-tauri/src/lib.rs) registers build information, validated system links and typed agent host commands. It starts with the host bridge disconnected.
- **Execution host** code includes [agent discovery, session and transport modules](apps/daemon/src/lib.rs), a [WSL bridge](apps/wsl-relay/src/main.rs), [SQLite session storage](crates/machina-persistence/src/lib.rs) and [read-only Git inspection](crates/machina-worktree/src/lib.rs). The [daemon executable](apps/daemon/src/main.rs) still handles only `--version`.
- **Desktop UI in fixtures and tests:** The desktop package includes semantic theme tokens (`orca-dark` default with a legacy `slate-dark` alias, `machina-dusk`, `midnight-slate`, `editorial-light`, and `high-contrast`), shared primitives including `SecuritySurface`, a responsive workbench shell, a worktree navigator and source control panel, and a chat pane with a floating composer, tool execution cards, a `SecuritySurface`-wrapped permission prompt card, and a host-scoped session provider. These views currently run against seeded catalogs and a simulated agent in the component fixture explorer and automated tests. They are not yet mounted in the native shell entry point.
- **Remaining integration** includes connecting the native workbench to a running daemon, exercising live ACP sessions across hosts and validating recovery after interruption. An isolated preview and element picker remain deferred. See the [roadmap](docs/roadmap.md) and [architecture](docs/architecture.md).

## Quick start

Install [Tauri v2 prerequisites](https://v2.tauri.app/start/prerequisites/), Git, rustup, Node 24 with Corepack, and [just](https://just.systems/). The repository pins Rust `1.100.1` ([rust-toolchain.toml](rust-toolchain.toml)) and pnpm `10.34.3` ([package.json](package.json)). The first build needs internet access. No AI account or API key is required.

```sh
just doctor
just setup
just dev
```

In the native window, expect **Native shell connected** along with the host OS, architecture, and protocol version. Use **Check again** to repeat the command. A browser-only preview cannot call `shell_info`. The status checks the shell itself, not a daemon.

### Explore the built UI components

Because the native entry point still renders `ShellCheck`, launch the dev-only component fixture explorer to interact with the workbench, worktree navigator, source control panel, and simulated chat views:

```sh
just fixtures-dev
```

For headless inspection and PNG captures written to `.local/fixtures/actual/`:

```sh
just fixtures-list
just fixtures-shot "design-system/primitives/Button:variants" dark
```

`just setup` does not download browsers automatically. To run Playwright E2E specs locally, install the pinned Chromium binary once:

```sh
just test-desktop-browsers
```

## Verification and tests

| Command | What it runs |
| --- | --- |
| `just test-desktop` | Desktop test type-checking (`tsconfig.test.json`), Vitest unit tests (`*.test.{ts,tsx}`), and headless Playwright specs (`*.spec.{ts,tsx}`). Focused variants: `just test-desktop-unit`, `just test-desktop-e2e`. |
| `just check-crate <pkg>` | Fast inner-loop Rust check for one workspace crate (`clippy --no-deps` with `CARGO_BUILD_WARNINGS=deny` and `cargo test -p <pkg>`). |
| `just check-diff` | [Checks selected by changed paths](docs/development.md#choosing-checks) against `HEAD`, including untracked files. Use `just agent check-diff` for a concise local handoff. |
| `just check` | Policy checks, Rust `fmt`/`clippy`/tests, `oxfmt`, `oxlint` (including `@shadcn/lint` and `react-doctor`), TypeScript checks, and `just test-desktop`. |
| `just agent verify` | Runs `just check`, the Clippy unwrap-rejection fixture, and debug builds for the Tauri shell, daemon, and WSL relay. Prints a concise summary and saves the full log under `.local/`. |
| `just audit` | Runs `cargo deny check` for Rust advisories, sources, bans, and licenses (requires `cargo-deny`). |

[CI](.github/workflows/ci.yml) runs trusted base PR scoping (`docs-skills` for approved docs and inert skill metadata only, `full` for everything else and all non-PR events), fast Linux policy/lint/unit checks, three-OS `just verify` with Node 24 and Playwright Chromium (`ubuntu-24.04`, `windows-2025`, `macos-26`), `cargo-deny` + `pnpm audit`, and credential-free security scanning (`actionlint`, `zizmor`, `gitleaks`, local Semgrep OSS), aggregated under `CI required` (plus daily cold-cache and advisory checks in [ci-nightly.yml](.github/workflows/ci-nightly.yml)). See the [CI guide](docs/ci.md), [testing guidelines](docs/testing.md), and [development guide](docs/development.md) for job maps, browser overrides, caching, and security policies.

## Where to work

| Change | Start here | Focused check |
| --- | --- | --- |
| Native shell entry & diagnostics | [main.tsx](apps/desktop/src/main.tsx) and [ShellCheck.tsx](apps/desktop/src/app/ShellCheck.tsx) | `corepack pnpm --filter @machina/desktop build` |
| Theme tokens & UI primitives | [tokens.css](apps/desktop/src/design-system/tokens.css), [primitives](apps/desktop/src/design-system/primitives/index.ts), and [style guide](docs/styleguide.md) | [Capture one affected fixture](apps/desktop/AGENTS.md#component-fixture--visual-review-loop) |
| Workbench shell | [workbench/index.ts](apps/desktop/src/workbench/index.ts) | [Capture one affected fixture](apps/desktop/AGENTS.md#component-fixture--visual-review-loop) |
| Worktrees & source control UI | [worktrees/index.ts](apps/desktop/src/features/worktrees/index.ts) | [Capture one affected fixture](apps/desktop/AGENTS.md#component-fixture--visual-review-loop) |
| Agent chat UI (simulated) | [chat/index.ts](apps/desktop/src/features/chat/index.ts) | [Capture one affected fixture](apps/desktop/AGENTS.md#component-fixture--visual-review-loop) |
| Component fixtures & capture runner | [define-fixture.ts](apps/desktop/src/component-fixtures/define-fixture.ts), [fixtures-shot.mts](scripts/fixtures/fixtures-shot.mts), and [desktop rules](apps/desktop/AGENTS.md) | `just fixtures-list` and `node --import tsx --test scripts/fixtures/fixtures.test.mts` |
| Desktop tests | [testing guide](docs/testing.md) and [desktop rules](apps/desktop/AGENTS.md) | `just test-desktop` |
| Native commands & permissions | [command registration](apps/desktop/src-tauri/src/lib.rs) and [capability](apps/desktop/src-tauri/capabilities/shell.json) | `just dev` |
| Shared contract & generated bindings | [Rust definitions](crates/machina-ipc-protocol/src/lib.rs) and [bindings.ts](apps/desktop/src/bindings/bindings.ts) | `cargo test -p machina-ipc-protocol` and `just check-codegen` |
| Daemon & WSL relay | [daemon](apps/daemon/src/lib.rs) and [relay](apps/wsl-relay/src/main.rs) | `cargo test -p machina-daemon -p machina-wsl-relay` |
| Rust libraries | [crate ownership](docs/architecture.md) | `cargo test -p <package>` once the package has tests |
| Guardrails, CI & task runner | [ci.yml](.github/workflows/ci.yml), [CI guide](docs/ci.md), [boundaries.mts](scripts/boundaries.mts), [tasks.mts](scripts/tasks.mts), and [scripts/ci/](scripts/ci/) | `just check-diff` and `node --import tsx --test scripts/boundaries.test.mts scripts/check-cache.test.mts scripts/ci/workflow-policy.test.mts` |
| Workflows, skills & decisions | [development guide](docs/development.md), [GitHub Issues workflow](docs/github-issues-pilot.md), [untrusted input policy](docs/github-untrusted-input.md), [skill catalog](docs/skills.md), [ADRs](docs/decisions/README.md), and [decision brief template](docs/decisions/decision-brief.template.html) | `just skills-check` and `just agent check-diff` |

## Release targets

Windows 11 native, Windows 11 with a WSL2 execution host, native macOS, and native Linux are all required for v1.0. Hosted native CI builds do not verify WSL2 relay forwarding, native WebView2/WKWebView/WebKitGTK rendering, DPI scaling, IME, focus transfer, or release packaging. See the [roadmap](docs/roadmap.md).

Read [Contributing](CONTRIBUTING.md), [Code of Conduct](CODE_OF_CONDUCT.md), [Security](SECURITY.md), [License](LICENSE), and [Third-party notices](THIRD_PARTY_NOTICES.md).
