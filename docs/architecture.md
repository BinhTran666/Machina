# Architecture

## Runtime boundaries

The desktop is a Tauri v2 application with React and TypeScript. The local shell reads build information through `shell_info`. Its `open_system_link` command validates HTTP, HTTPS and mailto links before handing them to the default application on the UI host. Preview webviews have no access to either command. The [session contract](agent-sessions.md) defines the daemon and desktop interfaces, generated wire types, runtime validation and offline compatibility traces. The workbench still uses the simulator.

The planned daemon owns Git, files, session processes and SQLite on the execution host. Windows users can choose native or WSL execution. Keep IPC and preview traffic separate. The WSL relay should forward authenticated frames without acquiring domain responsibilities.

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

These are ownership assignments. Most libraries contain only module documentation until the first behavior lands.

## Adding a capability

Prefer a module and a public behavior test in the existing owner. Add a trait for an actual adapter or test seam. Give a feature a new crate only when it needs a separate dependency or compilation boundary. Keep adapters out of pure decision code.

The direct workspace dependency allowlist and frontend import checks live in [boundaries.mjs](../scripts/boundaries.mjs). They inspect Cargo normal and build dependencies and parsed frontend imports. They cannot enforce OS isolation. Pair them with runtime denial tests. When a rule changes, include a negative fixture that demonstrates what is still rejected.

## Verification across hosts

Run native builds on Windows, macOS and Linux. Record real WSL relay survival separately. Test preview permissions and element capture in WebView2, WKWebView and WebKitGTK before choosing a cross-engine implementation. Do not advertise a configuration as supported based on compilation alone.
