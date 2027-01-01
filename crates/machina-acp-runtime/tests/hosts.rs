use machina_acp_runtime::{CODEX, Diagnostics, Host, Tools};
use std::time::Duration;

#[test]
fn host_loss_and_retry_revoke_only_their_own_login() {
    let mut checks = Diagnostics::default();
    let ubuntu = Host::Wsl("Ubuntu".into());
    let debian = Host::Wsl("Debian".into());
    let mut start = |host| {
        checks
            .begin(host, CODEX, Tools::default())
            .login(Duration::from_secs(30))
    };
    let windows = start(Host::Windows);
    let old = start(ubuntu.clone());
    let current = start(ubuntu.clone());
    let other = start(debian);

    assert!(!old.is_pending());
    assert!(current.is_pending());
    checks.disconnect(&ubuntu);
    assert!(!current.is_pending());
    assert!(windows.is_pending());
    assert!(other.is_pending());
}

#[tokio::test(flavor = "current_thread")]
async fn refuses_foreign_execution_and_expired_login() {
    use machina_acp_runtime::Failure;
    let mut checks = Diagnostics::default();
    let foreign = if cfg!(windows) {
        Host::Linux
    } else {
        Host::Windows
    };
    let attempt = checks.begin(foreign, CODEX, Tools::default());
    assert!(matches!(
        attempt.run(Duration::from_secs(1)).await,
        Err(Failure::WrongHost)
    ));
    let login = checks
        .begin(Host::local(), CODEX, Tools::default())
        .login(Duration::ZERO);
    assert_eq!(login.command(), None);
    assert!(matches!(
        login.recheck(Duration::from_secs(1)).await,
        Err(Failure::Timeout)
    ));
}

#[tokio::test(flavor = "current_thread")]
async fn stale_cancel_cannot_revoke_newer_probe_or_another_agent()
-> Result<(), machina_acp_runtime::Failure> {
    use machina_acp_runtime::{CLAUDE, Failure};
    let mut checks = Diagnostics::default();
    let old = checks.begin(Host::local(), CODEX, Tools::default());
    let next = checks.begin(Host::local(), CODEX, Tools::default());
    let other = checks.begin(Host::local(), CLAUDE, Tools::default());
    checks.cancel(old.identity());
    assert!(matches!(
        old.run(Duration::from_secs(1)).await,
        Err(Failure::Cancelled)
    ));
    let report = next.run(Duration::from_secs(1)).await?;
    assert_eq!(
        report.findings.installation,
        Err(Failure::MissingExecutable)
    );
    assert_eq!(report.findings.handshake, Err(Failure::MissingAdapter));
    assert!(other.identity().is_current());
    checks.disconnect(&Host::local());
    assert!(!report.identity.is_current());
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
async fn never_resolves_relative_paths_or_shell_shims() -> Result<(), machina_acp_runtime::Failure>
{
    use machina_acp_runtime::Failure;
    let mut checks = Diagnostics::default();
    let dir = tempfile::tempdir()?;
    let shim = dir.path().join("bad & call.cmd");
    std::fs::write(&shim, "@exit /b 99")?;
    let tools = Tools {
        cli: "codex".into(),
        adapter: Some(shim),
        adapter_script: None,
    };
    let report = checks
        .begin(Host::local(), CODEX, tools)
        .run(Duration::from_secs(1))
        .await?;
    assert_eq!(report.findings.installation, Err(Failure::UnsafePath));
    assert_eq!(report.findings.account, Err(Failure::UnsafePath));
    #[cfg(windows)]
    assert_eq!(report.findings.handshake, Err(Failure::UnsafePath));
    Ok(())
}

#[tokio::test(flavor = "current_thread")]
async fn losing_wsl_host_leaves_local_attempt_usable_and_revokes_wsl_login()
-> Result<(), machina_acp_runtime::Failure> {
    use machina_acp_runtime::Failure;
    let mut checks = Diagnostics::default();
    let local = Host::local();
    let wsl = if local == Host::Wsl("Ubuntu".into()) {
        Host::Wsl("Debian".into())
    } else {
        Host::Wsl("Ubuntu".into())
    };
    let wsl_login = checks
        .begin(wsl.clone(), CODEX, Tools::default())
        .login(Duration::from_secs(30));
    let local_attempt = checks.begin(local, CODEX, Tools::default());

    checks.disconnect(&wsl);
    assert!(!wsl_login.is_pending());
    assert!(matches!(
        wsl_login.recheck(Duration::from_secs(1)).await,
        Err(Failure::Cancelled)
    ));
    let report = local_attempt.run(Duration::from_secs(1)).await?;
    assert!(report.identity.is_current());
    assert_eq!(
        report.findings.installation,
        Err(Failure::MissingExecutable)
    );
    assert_eq!(report.findings.handshake, Err(Failure::MissingAdapter));
    Ok(())
}
