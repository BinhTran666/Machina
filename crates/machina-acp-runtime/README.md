# ACP sessions and account diagnostics

Run this on the execution host. Select a trusted CLI by absolute path. Use a native executable on Windows, including the packaged Codex binary behind the npm shim. An external adapter takes its own absolute path. For a Node adapter pass the absolute Node executable followed by the absolute JavaScript entry point. Machina never looks up an executable on PATH or installs one.

## Try it

The first command checks the installed Claude version on Windows. The second runs the offline walkthrough on any build host.

```powershell
cargo run -p machina-acp-runtime --example account -- version claude "$HOME\.local\bin\claude.exe"
cargo test -p machina-acp-runtime --test offline
```

For a **supervised** account check, substitute your reviewed paths and select `opencode`, `claude`, `codex` or `agy`. Omit the adapter argument for built-in ACP.

```sh
cargo run -p machina-acp-runtime --example account -- check codex /opt/bin/codex /opt/bin/codex-acp
cargo run -p machina-acp-runtime --example account -- login agy /opt/bin/agy
```

`check` invokes the tool's account probe and initializes the selected peer. `login` displays instructions. Run the indicated command in another terminal on the same host with the same trusted binary, profile and environment, outside a repository. Complete provider or browser steps there. Return and press Enter within five minutes for a fresh check. Type `q` and Enter to cancel, then rerun to retry. Stop any external login separately. Machina cannot undo a change made in the external terminal.

## Support matrix

Windows version and help probes were run against the listed executables. All account changes, status responses and ACP exchanges below were **simulated**. Real account status, sign-in and adapter authentication remain unverified for all four.

| Agent and Windows version | Discovery and account check | External login | ACP v1 source and live evidence | Offline results |
| --- | --- | --- | --- | --- |
| [OpenCode](https://opencode.ai/docs/cli/acp/) 2.4.1-1.19.4 | Native binary. Provider-specific status unsupported. A provider list cannot verify an account. | `opencode auth login`, choose provider | Built-in `opencode acp` advertised in help. Live initialization pending. | Handshake and denial passed. Account stayed unverified after fake login. Protocol mismatch rejected. |
| [Claude Code](https://code.claude.com/docs/en/cli-reference) 2.1.357 | Native binary. `claude auth status --json` requires consistent login flag and exit code. | `claude auth login` | Separate [claude-agent-acp](https://github.com/agentclientprotocol/claude-agent-acp) unavailable on PATH. | Signed out then in, handshake and denial passed. Generic failure unknown. Missing CLI, missing adapter and protocol mismatch tested. |
| [Codex](https://developers.openai.com/codex/cli/reference/) 0.180.0 | Packaged native binary. `codex login status` checks status text and exit code. | `codex login` | Separate [codex-acp](https://github.com/zed-industries/codex-acp) unavailable on PATH. | Signed out then in, handshake and denial passed. Incompatible version and generic failure unknown. Malformed frames, incompatible protocol, cancellation, superseding attempt and reconnect tested. |
| [Antigravity CLI](https://antigravity.google/docs/cli/reference/) 1.6.7 | Native binary. Require help to advertise `agy login --status`. | `agy login` | Built-in `agy acp` advertised in help. Live initialization pending. | Signed out then in, handshake and denial passed. Unknown failures, missing flags and protocol mismatch tested. |

The [ACP initialization](https://agentclientprotocol.com/protocol/v1/initialization) result reports a point-in-time exchange, recognized peer name, numeric version, load capability and count of advertised [authentication methods](https://agentclientprotocol.com/protocol/v1/authentication). Unknown names and nonnumeric versions are withheld. The adapter source describes the intended launch. The executable remains a trust decision for the caller. Diagnostics execute no advertised commands, authentication methods, sessions or prompts. A CLI login cannot establish adapter authentication.

## Runtime integration

Keep one `Diagnostics` registry per supervisor. Call `begin(Host::local(), agent, tools)` for every new check or retry. Keep a clone of `identity()` for cancellation. Run `version_only`, `run`, or `login` followed by `recheck` on a Tokio runtime with I/O and time enabled. Only publish results while `report.identity.is_current()`. Starting another attempt for the same host and agent supersedes the previous one. Call `disconnect` on host loss. Each WSL distro has a separate identity. No transport is provided here.

Use trusted host-controlled paths and environment. Each attempt runs in a fresh temporary directory outside Git. Direct child processes are stopped on cancellation or timeout. External tools inherit the host profile and can use their own credentials. Machina does not open credential files. This API provides no sandbox for an untrusted executable.

To add an integration, define an `Agent` in [agents.rs](src/agents.rs) and add it to `AGENTS`. Supply numeric version parsing, recognized peer names, terminal instructions, optional status parsing, and either built-in arguments with a help marker or an external adapter. Add a case in [the offline peer](tests/support/peer.rs) and a success and failure walkthrough. Host tracking, process supervision, stdio framing and the example are shared.

## Protocol checks

Define ACP wire requests, notifications, and replies as typed Serde structs and enums in [the wire module](src/acp/wire.rs). Decode fixed JSON fields with Serde and use named keys only for genuinely dynamic lookups. Workspace Clippy denies `wildcard_enum_match_arm` in [Cargo.toml](../../Cargo.toml), and the workspace-wide [Semgrep rules](../../.semgrep/machina.yml) reject literal field lookups and untyped `json!(...)` macros across production Rust crates. Keep literal JSON in the offline peer so tests independently check the protocol spelling.

With the CI version of Semgrep installed, run these checks from the repository root.

```sh
node --import tsx scripts/ci/verify-semgrep-rules.mts --require-semgrep
node --import tsx scripts/ci/run-semgrep.mts
cargo clippy --locked -p machina-acp-runtime --all-targets -- -D warnings
```

## Reusable sessions

Use the [session driver](src/session.rs) from the execution host. It starts one child per connection attempt. The [shared domain](../machina-domain/src/session.rs) provides identity. The [daemon adapter](../../apps/daemon/src/session_driver.rs) owns mapping admitted commands and sequencing events. Production daemon and desktop wiring is separate.

1. Resolve the trusted executable and profile on the owning host. Pass the corresponding `SessionScope` and an I/O timeout to `Connection::connect`. The driver checks the provider and local execution host before launch. The supervisor must bind the actual workspace, profile and fresh attempt. Supplying a profile ID does not change the OS account.
2. Intersect `Connection::support()` with host policy. If explicitly requested, `authenticate` accepts an advertised agent method by ID. Terminal sign-in stays external. An initialization response never proves authentication or access to a model.
3. Call `open` with the approved absolute workspace directory and `Open::New`. Keep `provider_session()` separate from the local conversation ID. Explicit `Open::Load` returns replay via `take_history()`. `Open::Resume` reattaches without replay. Both require advertised support.
4. Discover model choices from the current session's [configuration options](https://agentclientprotocol.com/protocol/v1/session-config-options). `select_model` requires a listed value and checks the resulting selection. An empty model list leaves selection unavailable.
5. Pass a fresh domain turn and a `Prompt` to `prompt`. Read `next` until `Update::Completed`. Preserve both the incoming scope and turn. Handle tool patches by tool ID. Treat text, diffs, file names and questions as untrusted private conversation content.
6. Return the exact `Request` with an explicit `Answer`. Only one request can be pending. Extra requests are declined. The driver accepts one-time permission choices and single-string [form questions](https://agentclientprotocol.com/protocol/v1/elicitation). It never selects a persistent grant, opens an authorization URL or supplies a filesystem or terminal service.
7. Call `cancel` with the active turn and a grace period. It dismisses outstanding decisions and waits for the matching cancelled result. Timeout, malformed traffic or an unexpected result retires the connection. Drop the session on host loss. Treat interrupted sends as unconfirmed and never replay them automatically.

**Current limits.** Frames are capped at 256 KiB including the newline. Initialization and control exchanges have frame-count limits of 64 and 256. A session supports one active prompt. Live steering is unavailable. Queueing belongs to the supervisor. Images, embedded text and host-reviewed HTTPS MCP endpoints are gated on peer capabilities. No CLI flags, MCP process commands or environment values come from conversation data.

**Offline coverage.** Run `cargo test -p machina-acp-runtime --test offline`. The [scripted peer](tests/support/live.rs) reads actual JSON-RPC lines and checks the driver's requests. The [scenarios](tests/support/scenarios.rs) cover all four launch definitions and a fifth compiled-in agent with a different flag, two prompts per process, denied writes, model and attachment negotiation, authentication failures, load and resume, cancellation and stale approvals after reconnect. The tests do not contact providers or submit billable prompts.

## Issue 11 verification

Revision 2 was implemented on `foundation/agent-sign-in` from `4dff520bfa502b8d42e063e40f705592a39c2238`. The original brief predates this checkout. The runtime crate was still a placeholder.

- AC1 and AC2 — [Offline checks](tests/offline.rs) exercise independent availability, incompatible version (`Failure::UnknownVersion`), four-agent broken-provider isolation, signed-out or unsupported status, cancellation, explicit fake login and fresh recheck for each integration. [Host tests](tests/hosts.rs) cover expired handoffs.
- AC3 and AC5 — The offline executable doubles as a real stdio subprocess. It checks the first request and denial reply, injects secret markers into success, signed-out, incompatible-version and error frames, and exercises malformed, mismatched, oversized, partial, stalled, superseded and closed streams. The test checks public findings and reconnects with a new child.
- AC4 — Host tests interleave simulated Windows, Ubuntu and Debian attempts, verifying WSL host loss revokes its login while the local host stays runnable. A process test covers mounted Windows npm shims. Native Windows ran locally. End-to-end WSL execution, native macOS and native Linux remain pending.
- AC6 — The matrix separates installed CLI evidence from offline results. Reproduce with `cargo test -p machina-acp-runtime`, `just agent check-diff` and `just agent verify`.
