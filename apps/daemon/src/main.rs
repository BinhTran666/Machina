fn main() -> std::process::ExitCode {
    if std::env::args_os()
        .nth(1)
        .is_some_and(|arg| arg == "--version")
    {
        println!(
            "{} {} (protocol {})",
            env!("CARGO_PKG_NAME"),
            env!("CARGO_PKG_VERSION"),
            machina_ipc_protocol::PROTOCOL_VERSION
        );
        return std::process::ExitCode::SUCCESS;
    }
    eprintln!("Daemon transport is not implemented in this bootstrap build.");
    std::process::ExitCode::FAILURE
}
