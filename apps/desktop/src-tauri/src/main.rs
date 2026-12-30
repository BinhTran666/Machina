#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod links;

#[tauri::command]
fn shell_info() -> machina_ipc_protocol::ShellInfo {
    machina_ipc_protocol::ShellInfo::current()
}

fn main() -> tauri::Result<()> {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            shell_info,
            links::open_system_link
        ])
        .run(tauri::generate_context!())
}
