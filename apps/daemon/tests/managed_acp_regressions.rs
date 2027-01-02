//! End-to-end regressions against the real `machina-daemon --supervised` executable.
use machina_daemon::{
    agent_catalog::AgentCatalog,
    transport::{HostChannel, TransportClient, TransportClientConfig},
};
use machina_ipc_protocol::{
    ActiveTurnState, AttemptId, CatalogQuery, CommandFrame, Delivery, DistroId, EventFrame,
    ExecutionHost, PermissionDecision, ProtocolVersion, RequestId, SendMode, SessionCommand,
    SessionError, SessionEvent, SessionId, SessionScope, StopReason, SubmissionId, ToolCallId,
    ToolStatus, TurnId, TurnRef, TurnUpdate, WorktreeId,
};
use machina_platform::{AuthSecret, ClientRole, DEFAULT_MAX_FRAME_BYTES, LocalEndpoint};
use serde_json::{Value, json};
use std::{
    env, fs,
    io::{self, BufRead, BufReader, Write},
    path::Path,
    process::{Child, Command, Stdio},
    time::{Duration, Instant},
};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

const TIMEOUT: Duration = Duration::from_secs(15);

fn session_err(err: SessionError) -> Box<dyn std::error::Error> {
    format!("{err:?}").into()
}

fn hidden(program: impl AsRef<std::ffi::OsStr>) -> Command {
    #[cfg(windows)]
    {
        let mut command = Command::new(program);
        std::os::windows::process::CommandExt::creation_flags(&mut command, 0x08000000);
        command
    }
    #[cfg(not(windows))]
    {
        Command::new(program)
    }
}

fn read_json() -> Result<Value> {
    let mut line = String::new();
    let bytes = io::stdin().read_line(&mut line)?;
    if bytes == 0 {
        return Err("stdin closed".into());
    }
    Ok(serde_json::from_str(&line)?)
}

fn write_json(value: &Value) -> Result<()> {
    let mut out = io::stdout().lock();
    writeln!(out, "{value}")?;
    out.flush()?;
    Ok(())
}

fn append_log(path: &Path, line: &str) -> Result<()> {
    let mut file = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)?;
    writeln!(file, "{line}")?;
    file.flush()?;
    Ok(())
}

fn wait_for_file(path: &Path, timeout: Duration) -> Result<()> {
    let start = Instant::now();
    while !path.exists() {
        if start.elapsed() > timeout {
            return Err("timed out waiting for gate file".into());
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    Ok(())
}

fn peer_tool_patches(req_id: &Value, diff_path: &str) -> Result<()> {
    for update in [
        json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "tool-1",
            "title": "Inspect",
            "status": "completed",
            "content": [{ "type": "content", "content": { "type": "text", "text": "line-1" } }]
        }),
        json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "tool-1",
            "status": "failed"
        }),
        json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "tool-1",
            "content": [{ "type": "content", "content": { "type": "text", "text": "line-2" } }]
        }),
        json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "tool-1",
            "content": [{ "type": "diff", "path": diff_path, "oldText": "old", "newText": "new" }]
        }),
    ] {
        write_json(&json!({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": { "sessionId": "offline", "update": update }
        }))?;
    }
    write_json(&json!({
        "jsonrpc": "2.0",
        "id": req_id,
        "result": { "stopReason": "end_turn" }
    }))
}

fn peer_expire_permission(req_id: &Value, log_path: &Path) -> Result<()> {
    write_json(&json!({
        "jsonrpc": "2.0",
        "id": 91,
        "method": "session/request_permission",
        "params": {
            "sessionId": "offline",
            "toolCall": { "toolCallId": "edit", "title": "Edit" },
            "options": [
                { "optionId": "allow", "kind": "allow_once" },
                { "optionId": "deny", "kind": "reject_once" }
            ]
        }
    }))?;
    let reply = read_json()?;
    if reply == json!({"jsonrpc":"2.0","id":91,"result":{"outcome":{"outcome":"cancelled"}}}) {
        append_log(log_path, "permission-cancelled")?;
    } else {
        append_log(log_path, &format!("unexpected-reply:{reply}"))?;
    }
    write_json(&json!({
        "jsonrpc": "2.0",
        "id": req_id,
        "result": { "stopReason": "end_turn" }
    }))
}

fn peer_expire_input(req_id: &Value, log_path: &Path) -> Result<()> {
    write_json(&json!({
        "jsonrpc": "2.0",
        "id": 92,
        "method": "elicitation/create",
        "params": {
            "sessionId": "offline",
            "mode": "form",
            "message": "Length?",
            "requestedSchema": {
                "type": "object",
                "properties": { "length": { "type": "string", "enum": ["short", "long"] } }
            }
        }
    }))?;
    let reply = read_json()?;
    if reply == json!({"jsonrpc":"2.0","id":92,"result":{"action":"cancel"}}) {
        append_log(log_path, "input-cancelled")?;
    } else {
        append_log(log_path, &format!("unexpected-reply:{reply}"))?;
    }
    write_json(&json!({
        "jsonrpc": "2.0",
        "id": req_id,
        "result": { "stopReason": "end_turn" }
    }))
}

fn run_peer() -> Result<()> {
    let scenario = env::var("MACHINA_TEST_SCENARIO")?;
    let log = env::var("MACHINA_TEST_LOG")?;
    let gate = env::var("MACHINA_TEST_GATE")?;
    let diff_path = env::var("MACHINA_TEST_DIFF_PATH").unwrap_or_default();
    let log_path = Path::new(&log);
    let gate_path = Path::new(&gate);

    let init = read_json()?;
    write_json(&json!({
        "jsonrpc": "2.0",
        "id": init["id"],
        "result": {
            "protocolVersion": 1,
            "agentInfo": { "name": "opencode", "version": "1.2.3" },
            "agentCapabilities": {},
            "authMethods": []
        }
    }))?;
    let open = read_json()?;
    write_json(&json!({
        "jsonrpc": "2.0",
        "id": open["id"],
        "result": { "sessionId": "offline" }
    }))?;

    loop {
        let Ok(req) = read_json() else {
            break;
        };
        if req["method"] != "session/prompt" {
            continue;
        }
        let text = req["params"]["prompt"][0]["text"]
            .as_str()
            .ok_or("prompt text")?;
        append_log(log_path, text)?;
        match scenario.as_str() {
            "late_stop" => {
                write_json(&json!({
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": {
                        "sessionId": "offline",
                        "update": {
                            "sessionUpdate": "agent_message_chunk",
                            "content": { "type": "text", "text": format!("reply-{text}") }
                        }
                    }
                }))?;
                write_json(&json!({
                    "jsonrpc": "2.0",
                    "id": req["id"],
                    "result": { "stopReason": "end_turn" }
                }))?;
            }
            "tool_patches" => peer_tool_patches(&req["id"], &diff_path)?,
            "detached_queue" => {
                if text == "hold" {
                    wait_for_file(gate_path, TIMEOUT)?;
                }
                write_json(&json!({
                    "jsonrpc": "2.0",
                    "id": req["id"],
                    "result": { "stopReason": "end_turn" }
                }))?;
            }
            "expire_permission" => peer_expire_permission(&req["id"], log_path)?,
            "expire_input" => peer_expire_input(&req["id"], log_path)?,
            "quiet_reload_cancel" => {
                write_json(&json!({
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": {
                        "sessionId": "offline",
                        "update": {
                            "sessionUpdate": "agent_message_chunk",
                            "content": { "type": "text", "text": "working" }
                        }
                    }
                }))?;
                loop {
                    let msg = read_json()?;
                    if msg["method"] == "session/cancel" {
                        append_log(log_path, "prompt-cancelled")?;
                        write_json(&json!({
                            "jsonrpc": "2.0",
                            "id": req["id"],
                            "result": { "stopReason": "cancelled" }
                        }))?;
                        break;
                    }
                }
            }
            _ => return Err("unknown scenario".into()),
        }
    }
    Ok(())
}

fn local_host() -> Result<ExecutionHost> {
    if cfg!(windows) {
        Ok(ExecutionHost::Windows {})
    } else if cfg!(target_os = "macos") {
        Ok(ExecutionHost::MacOS {})
    } else if let Some(distro) = env::var_os("WSL_DISTRO_NAME") {
        let name = distro.into_string().map_err(|_| "invalid distro")?;
        Ok(ExecutionHost::Wsl {
            distro: DistroId::try_from(name).map_err(|_| "invalid distro id")?,
        })
    } else {
        Ok(ExecutionHost::Linux {})
    }
}

struct DaemonGuard {
    child: Child,
    endpoint: LocalEndpoint,
    secret: AuthSecret,
    host: ExecutionHost,
    log: std::path::PathBuf,
    gate: std::path::PathBuf,
    diff_path: std::path::PathBuf,
    _dir: tempfile::TempDir,
}

impl DaemonGuard {
    fn spawn(scenario: &str) -> Result<Self> {
        let dir = tempfile::tempdir()?;
        let path = dir.path();
        let endpoint = LocalEndpoint::ephemeral(path, scenario)?;
        let secret_file = path.join("secret");
        let secret = AuthSecret::generate()?;
        secret.write_private_file(&secret_file)?;
        let log = path.join("peer.log");
        let gate = path.join("release.gate");
        let diff_path = path.join("edited.rs");
        let host = local_host()?;
        let mut child = hidden(env!("CARGO_BIN_EXE_machina-daemon"))
            .arg("--supervised")
            .env("MACHINA_ENDPOINT", endpoint.as_str())
            .env("MACHINA_SECRET_FILE", &secret_file)
            .env("MACHINA_DATABASE", path.join("sessions.db"))
            .env("MACHINA_WORKTREE", path)
            .env("MACHINA_WORKTREE_ID", "test")
            .env("MACHINA_OPENCODE", env::current_exe()?)
            .env("MACHINA_TEST_SCENARIO", scenario)
            .env("MACHINA_TEST_LOG", &log)
            .env("MACHINA_TEST_GATE", &gate)
            .env("MACHINA_TEST_DIFF_PATH", &diff_path)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()?;
        let mut ready = String::new();
        let stdout = child.stdout.take().ok_or("daemon stdout")?;
        BufReader::new(stdout).read_line(&mut ready)?;
        if ready.trim() != "ready" {
            let _killed = child.kill();
            let _waited = child.wait();
            return Err(format!("daemon did not become ready: {ready}").into());
        }
        Ok(Self {
            child,
            endpoint,
            secret,
            host,
            log,
            gate,
            diff_path,
            _dir: dir,
        })
    }

    async fn connect(&self) -> Result<TransportClient> {
        TransportClient::connect(
            self.endpoint.clone(),
            TransportClientConfig {
                expected_host: (&self.host).into(),
                secret: self.secret.clone(),
                role: ClientRole::Shell,
                max_frame_bytes: DEFAULT_MAX_FRAME_BYTES,
                handshake_timeout: Duration::from_secs(5),
                write_timeout: Duration::from_secs(5),
                max_in_flight: 64,
            },
        )
        .await
        .map_err(session_err)
    }

    fn log_lines(&self) -> Vec<String> {
        fs::read_to_string(&self.log)
            .map(|text| text.lines().map(ToOwned::to_owned).collect())
            .unwrap_or_default()
    }
}

impl Drop for DaemonGuard {
    fn drop(&mut self) {
        drop(self.child.stdin.take());
        let start = Instant::now();
        while start.elapsed() < Duration::from_secs(3) {
            if matches!(self.child.try_wait(), Ok(Some(_))) {
                return;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        let _killed = self.child.kill();
        let _waited = self.child.wait();
    }
}

fn turn_ref(id: &str, sub: &str) -> Result<TurnRef> {
    Ok(TurnRef {
        turn_id: TurnId::try_from(id.to_owned()).map_err(|_| "turn id")?,
        submission_id: SubmissionId::try_from(sub.to_owned()).map_err(|_| "sub id")?,
    })
}

async fn start_session(
    daemon: &DaemonGuard,
    client: &TransportClient,
    session_id: &str,
) -> Result<SessionScope> {
    let catalog = client
        .discover(CatalogQuery {
            protocol_version: ProtocolVersion,
            host: daemon.host.clone(),
            worktree_id: WorktreeId::try_from("test".to_owned()).map_err(|_| "worktree id")?,
            attempt_id: AttemptId::try_from("d1".to_owned()).map_err(|_| "attempt id")?,
        })
        .await
        .map_err(session_err)?;
    let entry = catalog
        .entries
        .into_iter()
        .find(|e| e.provider_id.0.as_str() == "opencode")
        .ok_or("opencode missing from catalog")?;
    let scope = SessionScope {
        host: daemon.host.clone(),
        worktree_id: WorktreeId::try_from("test".to_owned()).map_err(|_| "worktree id")?,
        provider_id: entry.provider_id,
        profile_id: entry.profile_id,
        session_id: SessionId::try_from(session_id.to_owned()).map_err(|_| "session id")?,
        attempt_id: AttemptId::try_from("a1".to_owned()).map_err(|_| "attempt id")?,
    };
    client
        .submit(CommandFrame {
            protocol_version: ProtocolVersion,
            scope: scope.clone(),
            command: SessionCommand::Start {
                model: None,
                mcp_servers: Vec::new(),
            },
        })
        .await
        .map_err(session_err)?;
    let ready = tokio::time::timeout(TIMEOUT, client.next(&scope, 0))
        .await?
        .map_err(session_err)?;
    if !matches!(ready.event, SessionEvent::Ready { .. }) {
        return Err("expected Ready event".into());
    }
    Ok(scope)
}

async fn next_event(
    client: &TransportClient,
    scope: &SessionScope,
    after: u32,
) -> Result<EventFrame> {
    tokio::time::timeout(TIMEOUT, client.next(scope, after))
        .await?
        .map_err(session_err)
}

async fn test_late_stop_preserves_session() -> Result<()> {
    let daemon = DaemonGuard::spawn("late_stop")?;
    let client = daemon.connect().await?;
    let scope = start_session(&daemon, &client, "late-stop").await?;
    let t1 = turn_ref("t1", "s1")?;
    client
        .submit(CommandFrame {
            protocol_version: ProtocolVersion,
            scope: scope.clone(),
            command: SessionCommand::Submit {
                turn: t1.clone(),
                mode: SendMode::Send,
                text: "first".to_owned(),
                attachments: Vec::new(),
            },
        })
        .await
        .map_err(session_err)?;
    let mut seq = 1;
    let mut done = false;
    while !done {
        let frame = next_event(&client, &scope, seq).await?;
        seq = frame.sequence.0.get();
        if matches!(
            frame.event,
            SessionEvent::Turn {
                update: TurnUpdate::Completed {
                    reason: StopReason::EndTurn
                },
                ..
            }
        ) {
            done = true;
        }
    }
    let stop_err = client
        .submit(CommandFrame {
            protocol_version: ProtocolVersion,
            scope: scope.clone(),
            command: SessionCommand::Stop { turn: t1 },
        })
        .await
        .err()
        .ok_or("expected late stop rejection")?;
    assert_eq!(stop_err, SessionError::Stale);

    let t2 = turn_ref("t2", "s2")?;
    client
        .submit(CommandFrame {
            protocol_version: ProtocolVersion,
            scope: scope.clone(),
            command: SessionCommand::Submit {
                turn: t2,
                mode: SendMode::Send,
                text: "second".to_owned(),
                attachments: Vec::new(),
            },
        })
        .await
        .map_err(session_err)?;
    let mut saw_second_reply = false;
    let mut saw_second_done = false;
    while !saw_second_done {
        let frame = next_event(&client, &scope, seq).await?;
        seq = frame.sequence.0.get();
        match frame.event {
            SessionEvent::Turn {
                update: TurnUpdate::Text { delta },
                ..
            } if delta == "reply-second" => saw_second_reply = true,
            SessionEvent::Turn {
                update:
                    TurnUpdate::Completed {
                        reason: StopReason::EndTurn,
                    },
                ..
            } => saw_second_done = true,
            SessionEvent::Ready { .. } | SessionEvent::Turn { .. } => {}
            SessionEvent::Error { error } => {
                return Err(format!("unexpected session error: {error:?}").into());
            }
        }
    }
    assert!(saw_second_reply);
    assert_eq!(daemon.log_lines(), vec!["first", "second"]);
    Ok(())
}

async fn test_tool_patches_and_diff_forwarding() -> Result<()> {
    let daemon = DaemonGuard::spawn("tool_patches")?;
    let client = daemon.connect().await?;
    let scope = start_session(&daemon, &client, "tool-patches").await?;
    let t1 = turn_ref("t1", "s1")?;
    client
        .submit(CommandFrame {
            protocol_version: ProtocolVersion,
            scope: scope.clone(),
            command: SessionCommand::Submit {
                turn: t1,
                mode: SendMode::Send,
                text: "patch".to_owned(),
                attachments: Vec::new(),
            },
        })
        .await
        .map_err(session_err)?;
    let mut tools = Vec::new();
    let mut diffs = Vec::new();
    let mut seq = 1;
    loop {
        let frame = next_event(&client, &scope, seq).await?;
        seq = frame.sequence.0.get();
        match frame.event {
            SessionEvent::Turn {
                update:
                    TurnUpdate::Tool {
                        tool_call_id,
                        title,
                        status,
                        output,
                    },
                ..
            } => tools.push((tool_call_id, title, status, output)),
            SessionEvent::Turn {
                update:
                    TurnUpdate::Diff {
                        tool_call_id,
                        path,
                        patch,
                    },
                ..
            } => diffs.push((tool_call_id, path, patch)),
            SessionEvent::Turn {
                update: TurnUpdate::Completed { .. },
                ..
            } => break,
            SessionEvent::Ready { .. } | SessionEvent::Turn { .. } => {}
            SessionEvent::Error { error } => {
                return Err(format!("unexpected error: {error:?}").into());
            }
        }
    }
    let expected_id = ToolCallId::try_from("tool-1".to_owned()).map_err(|_| "tool id")?;
    assert_eq!(
        tools,
        vec![
            (
                expected_id.clone(),
                "Inspect".to_owned(),
                ToolStatus::Completed,
                "line-1".to_owned()
            ),
            (
                expected_id.clone(),
                "Inspect".to_owned(),
                ToolStatus::Failed,
                "line-1".to_owned()
            ),
            (
                expected_id.clone(),
                "Inspect".to_owned(),
                ToolStatus::Failed,
                "line-2".to_owned()
            ),
            (
                expected_id.clone(),
                "Inspect".to_owned(),
                ToolStatus::Failed,
                "line-2".to_owned()
            ),
        ]
    );
    assert_eq!(
        diffs,
        vec![(
            expected_id,
            daemon.diff_path.to_string_lossy().into_owned(),
            "@@ -1,1 +1,1 @@\n-old\n+new".to_owned()
        )]
    );
    Ok(())
}

async fn test_detached_queue_promotes_without_next_poll() -> Result<()> {
    let daemon = DaemonGuard::spawn("detached_queue")?;
    let client = daemon.connect().await?;
    let scope = start_session(&daemon, &client, "detached-q").await?;
    let t1 = turn_ref("t1", "s1")?;
    let t2 = turn_ref("t2", "s2")?;
    client
        .submit(CommandFrame {
            protocol_version: ProtocolVersion,
            scope: scope.clone(),
            command: SessionCommand::Submit {
                turn: t1,
                mode: SendMode::Send,
                text: "hold".to_owned(),
                attachments: Vec::new(),
            },
        })
        .await
        .map_err(session_err)?;
    client
        .submit(CommandFrame {
            protocol_version: ProtocolVersion,
            scope: scope.clone(),
            command: SessionCommand::Submit {
                turn: t2,
                mode: SendMode::Queue,
                text: "queued-followup".to_owned(),
                attachments: Vec::new(),
            },
        })
        .await
        .map_err(session_err)?;
    let mut seq = 1;
    loop {
        let frame = next_event(&client, &scope, seq).await?;
        seq = frame.sequence.0.get();
        if matches!(
            frame.event,
            SessionEvent::Turn {
                update: TurnUpdate::Delivery {
                    state: Delivery::Queued
                },
                ..
            }
        ) {
            break;
        }
    }
    drop(client);
    fs::write(&daemon.gate, [])?;
    let start = Instant::now();
    while start.elapsed() < TIMEOUT {
        if daemon.log_lines() == vec!["hold", "queued-followup"] {
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    Err(format!(
        "queued follow-up did not dispatch without next(): {:?}",
        daemon.log_lines()
    )
    .into())
}

async fn test_rotation_cancels_pending_request(scenario: &str, expect_input: bool) -> Result<()> {
    let daemon = DaemonGuard::spawn(scenario)?;
    let client = daemon.connect().await?;
    let scope = start_session(&daemon, &client, scenario).await?;
    let t1 = turn_ref("t1", "s1")?;
    client
        .submit(CommandFrame {
            protocol_version: ProtocolVersion,
            scope: scope.clone(),
            command: SessionCommand::Submit {
                turn: t1.clone(),
                mode: SendMode::Send,
                text: "wait".to_owned(),
                attachments: Vec::new(),
            },
        })
        .await
        .map_err(session_err)?;
    let mut seq = 1;
    let request_id: RequestId = loop {
        let frame = next_event(&client, &scope, seq).await?;
        seq = frame.sequence.0.get();
        match frame.event {
            SessionEvent::Turn {
                update: TurnUpdate::PermissionRequested { request_id, .. },
                ..
            } if !expect_input => break request_id,
            SessionEvent::Turn {
                update: TurnUpdate::InputRequested { request_id, .. },
                ..
            } if expect_input => break request_id,
            SessionEvent::Ready { .. } | SessionEvent::Turn { .. } => {}
            SessionEvent::Error { error } => {
                return Err(format!("unexpected error: {error:?}").into());
            }
        }
    };
    let rotated = SessionScope {
        attempt_id: AttemptId::try_from("a2".to_owned()).map_err(|_| "attempt id")?,
        ..scope.clone()
    };
    let started = Instant::now();
    client
        .submit(CommandFrame {
            protocol_version: ProtocolVersion,
            scope: rotated.clone(),
            command: SessionCommand::Resume { after: seq },
        })
        .await
        .map_err(session_err)?;
    let expected_line = if expect_input {
        "input-cancelled"
    } else {
        "permission-cancelled"
    };
    let mut cancelled = false;
    while started.elapsed() < Duration::from_secs(10) {
        let lines = daemon.log_lines();
        if lines.iter().any(|l| l == expected_line) {
            cancelled = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    if !cancelled {
        return Err(format!(
            "peer did not receive cancellation after rotation: {:?}",
            daemon.log_lines()
        )
        .into());
    }
    let reply_cmd = if expect_input {
        SessionCommand::Input {
            turn: t1,
            request_id,
            answer: "short".to_owned(),
        }
    } else {
        SessionCommand::Permission {
            turn: t1,
            request_id,
            decision: PermissionDecision::AllowOnce,
        }
    };
    let err = client
        .submit(CommandFrame {
            protocol_version: ProtocolVersion,
            scope: rotated,
            command: reply_cmd,
        })
        .await
        .err()
        .ok_or("expected stale error replying to expired request")?;
    assert_eq!(err, SessionError::Stale);
    Ok(())
}

async fn test_quiet_reload_snapshot_and_cancel() -> Result<()> {
    let daemon = DaemonGuard::spawn("quiet_reload_cancel")?;
    let client = daemon.connect().await?;
    let scope = start_session(&daemon, &client, "quiet-reload").await?;
    let t1 = turn_ref("t1", "s1")?;
    client
        .submit(CommandFrame {
            protocol_version: ProtocolVersion,
            scope: scope.clone(),
            command: SessionCommand::Submit {
                turn: t1.clone(),
                mode: SendMode::Send,
                text: "hold-quiet".to_owned(),
                attachments: Vec::new(),
            },
        })
        .await
        .map_err(session_err)?;
    let mut seq = 1;
    loop {
        let frame = next_event(&client, &scope, seq).await?;
        seq = frame.sequence.0.get();
        if matches!(
            &frame.event,
            SessionEvent::Turn {
                update: TurnUpdate::Text { delta },
                ..
            } if delta == "working"
        ) {
            break;
        }
    }

    let rotated = SessionScope {
        attempt_id: AttemptId::try_from("a2".to_owned()).map_err(|_| "attempt id")?,
        ..scope.clone()
    };
    client
        .submit(CommandFrame {
            protocol_version: ProtocolVersion,
            scope: rotated.clone(),
            command: SessionCommand::Resume { after: seq },
        })
        .await
        .map_err(session_err)?;

    let stale_err = client
        .snapshot(&scope)
        .await
        .err()
        .ok_or("expected stale snapshot on superseded attempt")?;
    assert_eq!(stale_err, SessionError::Stale);

    let snap = client.snapshot(&rotated).await.map_err(session_err)?;
    assert_eq!(snap.scope, rotated);
    assert_eq!(snap.sequence, 0);
    let active = snap.active_turn.ok_or("expected active turn on reload")?;
    assert_eq!(active.turn, t1);
    assert_eq!(active.state, ActiveTurnState::Running);

    client
        .submit(CommandFrame {
            protocol_version: ProtocolVersion,
            scope: rotated.clone(),
            command: SessionCommand::Stop { turn: t1 },
        })
        .await
        .map_err(session_err)?;

    let cancelled = next_event(&client, &rotated, 0).await?;
    assert_eq!(cancelled.sequence.0.get(), 1);
    assert!(matches!(
        cancelled.event,
        SessionEvent::Turn {
            update: TurnUpdate::Completed {
                reason: StopReason::Cancelled
            },
            ..
        }
    ));
    let settled = client.snapshot(&rotated).await.map_err(session_err)?;
    assert_eq!(settled.sequence, 1);
    assert!(settled.active_turn.is_none());
    assert_eq!(daemon.log_lines(), vec!["hold-quiet", "prompt-cancelled"]);
    Ok(())
}

fn main() -> Result<()> {
    match env::args().nth(1).as_deref() {
        Some("--version") => {
            println!("1.2.3");
            return Ok(());
        }
        Some("acp") if env::args().nth(2).as_deref() == Some("--help") => {
            println!("acp");
            return Ok(());
        }
        Some("acp") => return run_peer(),
        _ => {}
    }
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    rt.block_on(async {
        test_late_stop_preserves_session().await?;
        println!("managed_acp_regressions: late_stop passed");
        test_tool_patches_and_diff_forwarding().await?;
        println!("managed_acp_regressions: tool_patches passed");
        test_detached_queue_promotes_without_next_poll().await?;
        println!("managed_acp_regressions: detached_queue passed");
        test_rotation_cancels_pending_request("expire_permission", false).await?;
        println!("managed_acp_regressions: expire_permission passed");
        test_rotation_cancels_pending_request("expire_input", true).await?;
        println!("managed_acp_regressions: expire_input passed");
        test_quiet_reload_snapshot_and_cancel().await?;
        println!("managed_acp_regressions: quiet_reload_cancel passed");
        Ok::<(), Box<dyn std::error::Error>>(())
    })
}
