use machina_platform::{AuthSecret, DEFAULT_MAX_FRAME_BYTES, DistroId, LocalEndpoint};
use machina_wsl_relay::serve_stdio_bridge;
use std::{path::PathBuf, process::ExitCode, time::Duration};

const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);
const WRITE_TIMEOUT: Duration = Duration::from_secs(5);

struct BridgeArgs {
    distro: DistroId,
    endpoint: LocalEndpoint,
    secret_file: PathBuf,
}

fn parse_bridge_args(args: &[String]) -> Option<BridgeArgs> {
    if args.first().map(String::as_str) != Some("bridge") {
        return None;
    }
    let mut distro: Option<String> = None;
    let mut endpoint: Option<String> = None;
    let mut secret_file: Option<String> = None;

    let mut idx = 1usize;
    while idx < args.len() {
        let flag = args.get(idx)?.as_str();
        let value = args.get(idx + 1)?.clone();
        match flag {
            "--distro" if distro.is_none() => distro = Some(value),
            "--endpoint" if endpoint.is_none() => endpoint = Some(value),
            "--secret-file" if secret_file.is_none() => secret_file = Some(value),
            _ => return None,
        }
        idx += 2;
    }

    let distro = DistroId::new(distro?).ok()?;
    let endpoint = LocalEndpoint::from_raw(endpoint?).ok()?;
    let secret_file = PathBuf::from(secret_file?);
    Some(BridgeArgs {
        distro,
        endpoint,
        secret_file,
    })
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().is_some_and(|arg| arg == "--version") {
        println!("{} {}", env!("CARGO_PKG_NAME"), env!("CARGO_PKG_VERSION"));
        return ExitCode::SUCCESS;
    }
    let Some(parsed) = parse_bridge_args(&args) else {
        eprintln!(
            "Invalid relay arguments: explicit --distro, --endpoint, and --secret-file required."
        );
        return ExitCode::FAILURE;
    };
    let Ok(secret) = AuthSecret::read_private_file(&parsed.secret_file) else {
        eprintln!("Failed to read relay authentication secret.");
        return ExitCode::FAILURE;
    };
    let Ok(runtime) = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    else {
        eprintln!("Failed to start relay runtime.");
        return ExitCode::FAILURE;
    };
    let result = runtime.block_on(serve_stdio_bridge(
        parsed.distro,
        parsed.endpoint,
        secret,
        DEFAULT_MAX_FRAME_BYTES,
        HANDSHAKE_TIMEOUT,
        WRITE_TIMEOUT,
    ));
    runtime.shutdown_background();
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            eprintln!("{err}");
            ExitCode::FAILURE
        }
    }
}
