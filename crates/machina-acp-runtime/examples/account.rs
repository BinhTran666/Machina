use machina_acp_runtime::{AGENTS, Account, Adapter, Diagnostics, Failure, Host, Report, Tools};
use std::{
    env,
    io::{self, IsTerminal, Read},
    path::PathBuf,
    process::ExitCode,
    sync::mpsc,
    time::Duration,
};

const BUDGET: Duration = Duration::from_secs(15);
const LOGIN_WINDOW: Duration = Duration::from_secs(300);

fn usage() {
    eprintln!(
        "Usage: account <version|check|login> <agent> <absolute-cli> [absolute-adapter [absolute-js-entry]]"
    );
    for agent in AGENTS {
        println!("{}  {:?}", agent.id, agent.adapter);
    }
}

fn show(report: &Report) {
    let result = &report.findings;
    match &result.installation {
        Ok(v) => println!("{} {v}", report.identity.agent().id),
        Err(error) => println!("CLI version unavailable ({error:?})"),
    }
    if result.account == Err(Failure::NotChecked) {
        return;
    }
    match &result.account {
        Ok(state) => println!("CLI account  {state:?}"),
        Err(reason) => println!("CLI account unverified ({reason:?})"),
    }
    println!("ACP source  {:?}", result.adapter);
    match &result.handshake {
        Ok(peer) => {
            let name = peer.reported_name.unwrap_or("unidentified peer");
            let version = peer
                .version
                .as_ref()
                .map(ToString::to_string)
                .unwrap_or_else(|| "unknown version".into());
            println!("ACP v1 verified with {name} {version}. Adapter authentication unverified.");
            println!(
                "{} advertised sign-in methods, {} permissions denied",
                peer.auth_methods, peer.denied_permissions
            );
        }
        Err(error) => println!("ACP unverified ({error:?})"),
    }
}

// A bounded confirmation only. Never accept or replay a browser callback.
fn wait_for_return() -> Result<(), Failure> {
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut first = [0];
        let confirmed =
            io::stdin().read_exact(&mut first).is_ok() && matches!(first[0], b'\r' | b'\n');
        let _sent = tx.send(confirmed);
    });
    match rx.recv_timeout(LOGIN_WINDOW) {
        Ok(true) => Ok(()),
        Err(mpsc::RecvTimeoutError::Timeout) => Err(Failure::Timeout),
        _ => Err(Failure::Cancelled),
    }
}

async fn run() -> Result<(), Failure> {
    let mut args = env::args_os().skip(1);
    let mode = args.next();
    let id = args.next();
    let Some(&agent) = AGENTS
        .iter()
        .find(|a| id.as_deref().is_some_and(|s| s == a.id))
    else {
        usage();
        return Err(Failure::Unsupported);
    };
    let tools = Tools {
        cli: args
            .next()
            .map(PathBuf::from)
            .ok_or(Failure::MissingExecutable)?,
        adapter: args.next().map(PathBuf::from),
        adapter_script: args.next().map(PathBuf::from),
    };
    if args.next().is_some()
        || (matches!(agent.adapter, Adapter::BuiltIn { .. }) && tools.adapter.is_some())
    {
        usage();
        return Err(Failure::Unsupported);
    }
    let mut checks = Diagnostics::default();
    let mut start = || checks.begin(Host::local(), agent, tools.clone());
    match mode.as_deref().and_then(|s| s.to_str()) {
        Some("version") => show(&start().version_only(BUDGET).await?),
        Some("check") => show(&start().run(BUDGET).await?),
        Some("login") if io::stdin().is_terminal() => {
            start().version_only(BUDGET).await?.findings.installation?;
            let login = start().login(LOGIN_WINDOW);
            let command = login.command().ok_or(Failure::Timeout)?;
            println!(
                "In another terminal on this host, outside any repository, run {command} using the same trusted CLI and profile."
            );
            println!("Complete any provider or browser steps there. Never paste credentials here.");
            println!(
                "Press Enter within five minutes to recheck, or type q and Enter to cancel. Rerun to retry."
            );
            if let Err(reason) = wait_for_return() {
                checks.cancel(login.identity());
                return Err(reason);
            }
            let report = login.recheck(BUDGET).await?;
            show(&report);
            if report.findings.account != Ok(Account::SignedIn) {
                println!("External sign-in remains unverified.");
            }
        }
        _ => {
            usage();
            return Err(Failure::Unsupported);
        }
    }
    Ok(())
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> ExitCode {
    match run().await {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("Diagnostic stopped ({error:?})");
            ExitCode::FAILURE
        }
    }
}
