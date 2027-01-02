use machina_platform::{AuthSecret, LocalEndpoint};
use std::{
    io::{BufRead, BufReader},
    process::{Command, Stdio},
};

#[test]
fn supervised_host_binds_and_releases_endpoint() -> Result<(), Box<dyn std::error::Error>> {
    let dir = tempfile::tempdir()?;
    let path = dir.path();
    let endpoint = LocalEndpoint::ephemeral(path, "startup")?;
    let secret = path.join("secret");
    AuthSecret::generate()?.write_private_file(&secret)?;
    for _ in 0..2 {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_machina-daemon"));
        #[cfg(windows)]
        std::os::windows::process::CommandExt::creation_flags(&mut cmd, 0x08000000);
        let mut child = cmd
            .arg("--supervised")
            .env("MACHINA_ENDPOINT", endpoint.as_str())
            .env("MACHINA_SECRET_FILE", &secret)
            .env("MACHINA_DATABASE", path.join("sessions.db"))
            .env("MACHINA_WORKTREE", path)
            .env("MACHINA_WORKTREE_ID", "test")
            .env("MACHINA_OPENCODE", std::env::current_exe()?)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()?;
        let mut line = String::new();
        BufReader::new(child.stdout.take().ok_or("stdout")?).read_line(&mut line)?;
        drop(child.stdin.take());
        let status = child.wait()?;
        assert_eq!(line.trim(), "ready");
        assert!(status.success());
        assert!(path.join("sessions.db").is_file());
    }
    Ok(())
}
