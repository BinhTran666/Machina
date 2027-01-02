//! Tauri native shell command registration and host-bridge state.

mod bridge;
mod commands;
mod connection;
mod links;

pub use bridge::{AgentHostBridge, BridgeFuture, HostBridgeState, RemoteHostBridge};

pub fn build_app<R: tauri::Runtime>(
    builder: tauri::Builder<R>,
    bridge: HostBridgeState,
) -> tauri::Builder<R> {
    builder
        .manage(bridge)
        .invoke_handler(tauri::generate_handler![
            commands::shell_info,
            links::open_system_link,
            commands::agent_host_discover,
            commands::agent_host_submit,
            commands::agent_host_next,
            commands::agent_host_cancel_next,
            commands::agent_host_snapshot
        ])
}

pub fn run() -> tauri::Result<()> {
    build_app(
        tauri::Builder::default(),
        HostBridgeState::configured().unwrap_or_else(|_| HostBridgeState::disconnected()),
    )
    .run(tauri::generate_context!())
}
