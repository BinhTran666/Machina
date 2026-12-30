fn main() {
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&["shell_info", "open_system_link"]),
    ))
    .unwrap_or_else(|err| {
        eprintln!("{err}");
        std::process::exit(1);
    });
}
