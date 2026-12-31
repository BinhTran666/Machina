# Architecture

## Runtime boundaries

The [desktop entry point](../apps/desktop/src/main.tsx) mounts the shell diagnostic. The [shell capability](../apps/desktop/src-tauri/capabilities/shell.json) restricts build information, validated HTTP, HTTPS and mailto links, and agent host commands to the local shell webview. Links open on the UI host. The [Tauri builder](../apps/desktop/src-tauri/src/lib.rs) registers discovery, submit, next and cancel-next commands and starts with a disconnected bridge. The workbench runs in fixtures and tests.

The [daemon library](../apps/daemon/src/lib.rs) owns agent discovery, sessions and authenticated transport. Its [executable](../apps/daemon/src/main.rs) only reports version information. The [WSL relay](../apps/wsl-relay/src/main.rs) supports a stdio bridge to an execution host. Keep Git, files, processes and SQLite on that host. Keep preview traffic separate from the [session protocol](agent-sessions.md).

## Ownership

| Workspace member | Responsibility |
| --- | --- |
| machina-desktop-tauri | Native commands, webviews and provider composition |
| machina-daemon | Execution-host use cases and process supervision |
| machina-wsl-relay | Windows-to-distro transport |
| machina-domain | Stable IDs and shared values |
| machina-ipc-protocol | Versioned messages, compatibility fixtures and code generation |
| machina-review-engine | Anchor relocation, draft batches and delivery decisions |
| machina-worktree | Git operations and setup policies |
| machina-acp-runtime | ACP stdio and agent lifecycle |
| machina-persistence | Host-local storage and migrations |
| machina-platform | OS-level process and path primitives |
| machina-provider-github, machina-provider-linear, machina-provider-azdo | Read-only issue and PR adapters |

These assignments describe where behavior belongs. Check the owning library and its callers separately to determine what the running shell can reach.

## Adding a capability

Prefer a module and a public behavior test in the existing owner. Add a trait for an actual adapter or test seam. Give a feature a new crate only when it needs a separate dependency or compilation boundary. Keep adapters out of pure decision code.

The direct workspace dependency allowlist and frontend import checks live in [boundaries.mts](../scripts/boundaries.mts). They inspect Cargo normal and build dependencies and parsed frontend imports. They cannot enforce OS isolation. Pair them with runtime denial tests. When a rule changes, include a negative fixture that demonstrates what is still rejected.

## Verification across hosts

Run native builds on Windows, macOS and Linux. Record real WSL relay survival separately. Test preview permissions and element capture in WebView2, WKWebView and WebKitGTK before choosing a cross-engine implementation. Do not advertise a configuration as supported based on compilation alone.
