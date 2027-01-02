//! Hidden integration harness. Build machina-daemon, then run this example
//! with its absolute executable path. Append --stdio for JSONL shell requests.
//! Optionally set OFFLINE_NODE to override the default `node` executable on PATH.
use machina_desktop_tauri::{HostBridgeState, build_app};
use machina_platform::{AuthSecret, LocalEndpoint};
use serde_json::{Value, json};
use std::{
    env, fs,
    io::{self, BufRead, BufReader, Write},
    path::Path,
    process::{Child, Command, Stdio},
    time::Duration,
};
use tauri::{
    WebviewUrl, WebviewWindowBuilder,
    ipc::{CallbackFn, InvokeBody, InvokeError, InvokeResponse},
    webview::InvokeRequest,
};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
#[path = "offline_route/interruption.rs"]
mod interruption;
#[path = "offline_route/providers.rs"]
mod providers;

#[cfg(windows)]
fn hidden(program: impl AsRef<std::ffi::OsStr>) -> Command {
    let mut command = Command::new(program);
    std::os::windows::process::CommandExt::creation_flags(&mut command, 0x08000000);
    command
}

#[cfg(not(windows))]
fn hidden(program: impl AsRef<std::ffi::OsStr>) -> Command {
    Command::new(program)
}

fn peer() -> Result<()> {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..");
    let log = fs::OpenOptions::new()
        .append(true)
        .create(true)
        .open(env::var_os("OFFLINE_DELIVERIES").ok_or("delivery path")?)?;
    if let Some(path) = env::var_os("OFFLINE_INTERRUPT") {
        return interruption::peer(Path::new(&path), log);
    }
    let node = env::var_os("OFFLINE_NODE").unwrap_or_else(|| "node".into());
    let status = hidden(node)
        .current_dir(root)
        .args(["--import", "tsx", "scripts/agent-session/peer.mts"])
        .stderr(log)
        .status()?;
    if !status.success() {
        return Err("offline peer failed".into());
    }
    Ok(())
}

fn shell() -> Result<()> {
    let app = build_app(tauri::test::mock_builder(), HostBridgeState::configured()?)
        .build(tauri::generate_context!())?;
    let window = WebviewWindowBuilder::new(&app, "shell", WebviewUrl::default()).build()?;
    for line in io::stdin().lock().lines() {
        let row: Value = serde_json::from_str(&line?)?;
        let id = row["id"].clone();
        let cmd = row["cmd"].as_str().ok_or("cmd")?;
        if !matches!(
            cmd,
            "agent_host_discover"
                | "agent_host_submit"
                | "agent_host_next"
                | "agent_host_cancel_next"
                | "agent_host_snapshot"
        ) {
            return Err("unknown command".into());
        }
        window.as_ref().clone().on_message(
            InvokeRequest {
                cmd: cmd.into(),
                callback: CallbackFn(0),
                error: CallbackFn(1),
                url: window.url()?,
                body: InvokeBody::Json(row["body"].clone()),
                headers: Default::default(),
                invoke_key: tauri::test::INVOKE_KEY.into(),
            },
            Box::new(move |_, _, response, _, _| {
                let reply = match response {
                    InvokeResponse::Ok(body) => {
                        json!({"id":id,"ok":body.deserialize::<Value>().ok()})
                    }
                    InvokeResponse::Err(InvokeError(error)) => json!({"id":id,"error":error}),
                };
                println!("{reply}");
            }),
        );
    }
    Ok(())
}

struct Client {
    child: Child,
    output: BufReader<std::process::ChildStdout>,
}
impl Client {
    fn send(&mut self, id: u32, cmd: &str, body: Value) -> Result<()> {
        writeln!(
            self.child.stdin.as_mut().ok_or("stdin")?,
            "{}",
            json!({"id":id,"cmd":cmd,"body":body})
        )?;
        Ok(())
    }
    fn read(&mut self) -> Result<Value> {
        let mut line = String::new();
        self.output.read_line(&mut line)?;
        Ok(serde_json::from_str(&line)?)
    }
    fn call(&mut self, cmd: &str, body: Value) -> Result<Value> {
        self.send(0, cmd, body)?;
        let reply = self.read()?;
        if let Some(err) = reply.get("error") {
            return Err(format!("{cmd}: {err}").into());
        }
        Ok(reply["ok"].clone())
    }
    fn submit(&mut self, scope: &Value, command: Value) -> Result<Value> {
        self.call(
            "agent_host_submit",
            json!({"frame":{"protocolVersion":1,"scope":scope,"command":command}}),
        )
    }
    fn next(&mut self, scope: &Value, after: u32) -> Result<Value> {
        let frame = self.call(
            "agent_host_next",
            json!({"scope":scope,"after":after,"requestId":format!("poll-{after}")}),
        )?;
        assert_eq!(frame["sequence"], after + 1);
        assert_eq!(frame["scope"], *scope);
        Ok(frame["event"].clone())
    }
}
impl Drop for Client {
    fn drop(&mut self) {
        drop(self.child.stdin.take());
        let _status = self.child.wait();
    }
}

fn reload(
    client: &mut Client,
    rival: &mut Client,
    scope: &mut Value,
    after: u32,
    attempt: &str,
) -> Result<()> {
    let old = scope.clone();
    scope["attemptId"] = json!(attempt);
    let resume = json!({"kind":"resume","after":after});
    let body = json!({"frame":{"protocolVersion":1,"scope":scope,"command":resume}});
    client.send(
        1,
        "agent_host_next",
        json!({"scope":old,"after":after,"requestId":format!("waiting-{attempt}")}),
    )?;
    std::thread::sleep(Duration::from_millis(100));
    rival.send(4, "agent_host_submit", body.clone())?;
    client.send(2, "agent_host_submit", body)?;
    assert_eq!(rival.read()?, json!({"id":4,"error":"conflict"}));
    let first = client.read()?;
    if first["id"] == 2 {
        assert_eq!(first, json!({"id":2,"ok":null}));
    }
    let mut results = [first, client.read()?];
    results.sort_by_key(|v| v["id"].as_u64());
    assert_eq!(results[0], json!({"id":1,"error":"stale"}));
    assert_eq!(results[1], json!({"id":2,"ok":null}));
    assert!(client.next(&old, 0).is_err());
    assert!(client.submit(&old, resume).is_err());
    assert!(
        client
            .submit(&old, json!({"kind":"saveDraft","text":"obsolete"}))
            .is_err()
    );
    Ok(())
}

fn trace(
    mut launch: impl FnMut() -> Result<Client>,
    gate: Option<&Path>,
    mode: Option<&str>,
) -> Result<Vec<String>> {
    let mut client = launch()?;
    let host = json!({"kind":env::consts::OS});
    let catalog = client.call(
        "agent_host_discover",
        json!({"query":{"protocolVersion":1,"host":host,"worktreeId":"test","attemptId":"probe"}}),
    )?;
    if mode == Some("--providers") {
        return providers::trace(&mut client, &catalog);
    }
    let entry = &catalog["entries"][0];
    assert_eq!(entry["adapter"], "ready", "{entry}");
    let mut scope = json!({"host":host,"worktreeId":"test","providerId":entry["providerId"],"profileId":entry["profileId"],"sessionId":"chat","attemptId":"a1"});
    if let Some(gate) = gate {
        return interruption::trace(
            &mut client,
            &mut scope,
            gate,
            mode == Some("--reload-decision"),
        );
    }
    let start = json!({"kind":"start","model":null,"mcpServers":[]});
    client.submit(&scope, start.clone())?;
    assert_eq!(client.next(&scope, 0)?["kind"], "ready");
    assert!(client.submit(&scope, start).is_err());
    let mut desktop = Vec::new();
    let mut rival = launch()?;
    let mut cursor = 1;
    for text in ["first", "second"] {
        let turn = json!({"turnId":text,"submissionId":text});
        client.submit(
            &scope,
            json!({"kind":"submit","mode":"send","turn":turn,"text":text,"attachments":[]}),
        )?;
        for _ in 0..3 {
            let event = client.next(&scope, cursor)?;
            cursor += 1;
            assert_eq!(event["turn"], turn);
            let update = &event["update"];
            desktop.push(match update["kind"].as_str() {
                Some("tool") => update["toolCallId"].as_str().ok_or("tool")?.to_owned(),
                Some("text") => update["delta"].as_str().ok_or("text")?.to_owned(),
                Some("completed") if update["reason"] == "endTurn" => "end_turn".into(),
                _ => return Err("unexpected update".into()),
            });
        }
        reload(
            &mut client,
            &mut rival,
            &mut scope,
            cursor,
            if text == "first" { "a2" } else { "a3" },
        )?;
        cursor = 0;
        assert!(
            client
                .submit(
                    &scope,
                    json!({"kind":"submit","mode":"send","turn":turn,"text":text,"attachments":[]})
                )
                .is_err()
        );
    }
    let mut oldest = scope.clone();
    oldest["attemptId"] = json!("a1");
    assert!(
        client
            .submit(&oldest, json!({"kind":"resume","after":0}))
            .is_err()
    );
    assert!(client.next(&oldest, 0).is_err());
    drop(rival);
    for attempt in ["a4", "a5"] {
        drop(client);
        client = launch()?;
        let old = scope.clone();
        scope["attemptId"] = json!(attempt);
        client.submit(&scope, json!({"kind":"resume","after":cursor}))?;
        cursor = 0;
        assert!(client.next(&old, 0).is_err());
        assert!(client.submit(&scope,json!({"kind":"submit","mode":"send","turn":{"turnId":"first","submissionId":"first"},"text":"first","attachments":[]})).is_err());
        client.send(
            1,
            "agent_host_next",
            json!({"scope":scope,"after":0,"requestId":"waiting"}),
        )?;
        std::thread::sleep(Duration::from_millis(100));
        client.send(2, "agent_host_cancel_next", json!({"requestId":"waiting"}))?;
        let mut responses = [client.read()?, client.read()?];
        responses.sort_by_key(|v| v["id"].as_u64());
        assert_eq!(responses[0], json!({"id":1,"error":"interrupted"}));
        assert_eq!(responses[1], json!({"id":2,"ok":null}));
    }
    Ok(desktop)
}

fn run(daemon: &Path, mode: Option<&str>) -> Result<()> {
    let stdio = mode == Some("--stdio");
    if !daemon.is_absolute() {
        return Err("absolute daemon path required".into());
    }
    let temp = tempfile::tempdir()?;
    let dir = temp.path();
    let endpoint = LocalEndpoint::ephemeral(dir, "route")?;
    let secret = dir.join("secret");
    AuthSecret::generate()?.write_private_file(&secret)?;
    let deliveries = dir.join("deliveries");
    let exe = env::current_exe()?;
    let config = |cmd: &mut Command| {
        cmd.env("MACHINA_ENDPOINT", endpoint.as_str())
            .env("MACHINA_SECRET_FILE", &secret);
    };
    let mut host = hidden(daemon);
    let providers = mode == Some("--providers");
    providers::configure(&mut host, dir, &exe, providers)?;
    let gate = matches!(mode, Some("--interrupt" | "--reload-decision")).then(|| dir.join("exit"));
    host.env_remove("OFFLINE_INTERRUPT");
    if let Some(path) = &gate {
        host.env("OFFLINE_INTERRUPT", path);
    }
    config(&mut host);
    let mut host = host
        .arg("--supervised")
        .env("MACHINA_DATABASE", dir.join("db"))
        .env("MACHINA_WORKTREE", dir)
        .env("MACHINA_WORKTREE_ID", "test")
        .env("OFFLINE_DELIVERIES", &deliveries)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()?;
    let mut line = String::new();
    BufReader::new(host.stdout.take().ok_or("daemon stdout")?).read_line(&mut line)?;
    assert_eq!(line.trim(), "ready");
    let client = || {
        let mut cmd = hidden(&exe);
        config(&mut cmd);
        cmd.arg("--shell");
        cmd
    };
    let desktop = if stdio {
        if !client().status()?.success() {
            return Err("shell failed".into());
        }
        Vec::new()
    } else {
        trace(
            || {
                let mut child = client()
                    .stdin(Stdio::piped())
                    .stdout(Stdio::piped())
                    .spawn()?;
                let output = BufReader::new(child.stdout.take().ok_or("stdout")?);
                Ok(Client { child, output })
            },
            gate.as_deref(),
            mode,
        )?
    };
    drop(host.stdin.take());
    assert!(host.wait()?.success());
    if providers {
        // Windows can briefly retain the executable after the host retires it.
        for name in ["MACHINA_CLAUDE_ADAPTER", "MACHINA_CODEX_ADAPTER"] {
            let file = dir.join(format!("{name}{}", env::consts::EXE_SUFFIX));
            for _ in 0..100 {
                if fs::remove_file(&file).is_ok() {
                    break;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            assert!(!file.exists());
        }
    }
    let log = fs::read_to_string(deliveries)?;
    let delivered = log.lines().collect::<Vec<_>>();
    verify(mode, &delivered, &desktop)
}

fn verify(mode: Option<&str>, delivered: &[&str], desktop: &[String]) -> Result<()> {
    if mode == Some("--stdio") {
        eprintln!("{}", json!({"delivered":delivered}));
    } else {
        println!("{}", json!({"delivered":delivered,"desktop":desktop}));
        if mode == Some("--providers") {
            return providers::verify(delivered, desktop);
        }
        assert_eq!(delivered, ["first", "second"]);
        if matches!(mode, Some("--interrupt" | "--reload-decision")) {
            assert_eq!(
                desktop,
                [
                    "interrupted",
                    "permissionRequested",
                    "queued",
                    "interrupted"
                ]
            );
            return Ok(());
        }
        assert_eq!(
            desktop,
            [
                "inspect-1",
                "reply-1",
                "end_turn",
                "inspect-2",
                "reply-2",
                "end_turn"
            ]
        );
    }
    Ok(())
}

fn main() -> Result<()> {
    if providers::fixture()? {
        return Ok(());
    }
    match env::args().nth(1).as_deref() {
        Some("--version") => println!("1.2.3"),
        Some("acp") if env::args().nth(2).as_deref() == Some("--help") => println!("acp"),
        Some("acp") => return peer(),
        Some("--shell") => return shell(),
        Some(path) => {
            return run(Path::new(path), env::args().nth(2).as_deref());
        }
        None => return Err("daemon path required".into()),
    }
    Ok(())
}
