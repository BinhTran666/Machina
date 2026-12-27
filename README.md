# Machina

An MIT-licensed desktop workbench for reviewing changes and working with coding agents over the Agent Client Protocol (ACP).

**Bootstrap build.** The Tauri shell displays the native OS, architecture and contract version through a typed Rust command. The daemon and WSL relay implement only `--version` and exit with an error for unsupported operations. Worktrees, live agent sessions, review tabs and remote providers are planned. There are no public releases yet.

## Quick start

Install [Tauri v2 prerequisites](https://v2.tauri.app/start/prerequisites/), Git, rustup, Node 24 with Corepack and [just](https://just.systems/). The repository pins Rust 1.100.1 and pnpm 10.34.3. The first build needs internet access. No AI account or API key is required.

```sh
just doctor
just setup
just dev
```

Expect **Native shell connected** and the host OS. Use **Check again** to repeat the request. A browser-only preview cannot call the native API. The status describes the shell, independently of any daemon.

## Where to work

| Change | Start here | Focused check |
| --- | --- | --- |
| Desktop diagnostics | [React entry](apps/desktop/src/app/ShellCheck.tsx) and [theme tokens](apps/desktop/src/design-system/tokens.css) | `corepack pnpm --filter @machina/desktop build` |
| UI primitives & fixtures | [Primitives](apps/desktop/src/design-system/primitives/index.ts), [style guide](docs/styleguide.md) and [desktop rules](apps/desktop/AGENTS.md) | `just fixtures-shot "*" both` |
| Desktop tests | [Testing guide](docs/testing.md) and [desktop rules](apps/desktop/AGENTS.md) | `just test-desktop` |
| Native commands and permissions | [Tauri entry](apps/desktop/src-tauri/src/main.rs) and [capability](apps/desktop/src-tauri/capabilities/shell.json) | `just dev` |
| Shared contract | [Rust definitions](crates/machina-ipc-protocol/src/lib.rs) | `cargo test -p machina-ipc-protocol` and `just check-codegen` |
| Daemon and WSL | [Daemon](apps/daemon/src/main.rs) and [relay](apps/wsl-relay/src/main.rs) | `cargo run -p machina-daemon -- --version` |
| Git, ACP, review, storage, platform and providers | [Crate ownership](docs/architecture.md) | `cargo test -p <package>` once the package has tests |
| Guardrails | [Boundary checks](scripts/boundaries.mjs) and [negative cases](scripts/boundaries.test.mjs) | `node --test scripts/boundaries.test.mjs` |
| Agent workflows | [Development guide](docs/development.md), [GitHub Issues workflow](docs/github-issues-pilot.md) and [ADRs](docs/decisions/README.md) | `just agent verify` |

## Release targets

Windows 11 native, Windows 11 with a WSL2 execution host, native macOS and native Linux are all required for v1.0. Hosted native builds alone cannot verify WSL, interactive WebView behavior or release packaging. See the [roadmap](docs/roadmap.md).

Read [Contributing](CONTRIBUTING.md), [Security](SECURITY.md), [License](LICENSE) and [Third-party notices](THIRD_PARTY_NOTICES.md).
