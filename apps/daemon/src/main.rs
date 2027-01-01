use std::process::ExitCode;

#[tokio::main(flavor = "current_thread")]
async fn main() -> ExitCode {
    let arg = std::env::args_os().nth(1);
    if arg.as_deref() == Some("--version".as_ref()) {
        println!(
            "{} {} (protocol {})",
            env!("CARGO_PKG_NAME"),
            env!("CARGO_PKG_VERSION"),
            machina_ipc_protocol::PROTOCOL_VERSION
        );
        return ExitCode::SUCCESS;
    }
    let supervised = arg.as_deref() == Some("--supervised".as_ref());
    if (arg.is_some() && !supervised) || machina_daemon::serve(supervised).await.is_err() {
        eprintln!("Execution host unavailable.");
        return ExitCode::FAILURE;
    }
    ExitCode::SUCCESS
}
