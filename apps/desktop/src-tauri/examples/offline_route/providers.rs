//! Offline CLI and ACP processes with distinct executable identities.
use super::{Client, Result};
use serde_json::{Value, json};
use std::{
    env, fs,
    io::{self, Write},
    path::Path,
    process::Command,
    time::{Duration, Instant},
};

pub(super) fn configure(host: &mut Command, dir: &Path, exe: &Path, enabled: bool) -> Result<()> {
    for id in ["OPENCODE", "CODEX", "CLAUDE", "AGY"] {
        for suffix in ["", "_ADAPTER", "_ADAPTER_SCRIPT", "_CAPABILITIES"] {
            host.env_remove(format!("MACHINA_{id}{suffix}"));
        }
    }
    if enabled {
        for id in ["CODEX", "CLAUDE"] {
            for suffix in ["", "_ADAPTER"] {
                let name = format!("MACHINA_{id}{suffix}");
                let file = dir.join(format!("{name}{}", env::consts::EXE_SUFFIX));
                fs::copy(exe, &file)?;
                // Check each fixture identity before starting the host's timed
                // discovery. First launch on Windows can take several seconds.
                let check = super::hidden(&file).arg("--fixture-id").output()?;
                assert!(check.status.success());
                assert_eq!(String::from_utf8(check.stdout)?.trim(), name);
                host.env(name, file);
            }
        }
        host.env("MACHINA_CLAUDE_CAPABILITIES", "{}");
    } else {
        host.env("MACHINA_OPENCODE", exe);
    }
    Ok(())
}

pub(super) fn fixture() -> Result<bool> {
    let exe = env::current_exe()?;
    let name = exe
        .file_stem()
        .and_then(|s| s.to_str())
        .ok_or("file name")?;
    if env::args().nth(1).as_deref() == Some("--fixture-id") {
        println!("{name}");
        return Ok(true);
    }
    match name {
        "MACHINA_CODEX" if env::args().nth(1).as_deref() == Some("--version") => {
            println!("codex-cli 1.2.3")
        }
        "MACHINA_CLAUDE" if env::args().nth(1).as_deref() == Some("--version") => {
            println!("1.2.3 (Claude Code)")
        }
        "MACHINA_CODEX" => {
            assert_eq!(env::args().skip(1).collect::<Vec<_>>(), ["login", "status"]);
            println!("Logged in using offline");
        }
        "MACHINA_CLAUDE" => {
            assert_eq!(
                env::args().skip(1).collect::<Vec<_>>(),
                ["auth", "status", "--json"]
            );
            println!("{}", json!({"loggedIn":true}));
        }
        "MACHINA_CODEX_ADAPTER" => peer("codex-acp")?,
        "MACHINA_CLAUDE_ADAPTER" => peer("claude-agent-acp")?,
        _ => return Ok(false),
    }
    Ok(true)
}

fn read() -> Result<Value> {
    let mut line = String::new();
    io::stdin().read_line(&mut line)?;
    Ok(serde_json::from_str(&line)?)
}

fn reply(id: &Value, result: Value) {
    println!("{}", json!({"jsonrpc":"2.0","id":id,"result":result}));
}

fn update(name: &str, text: &str) {
    println!(
        "{}",
        json!({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":name,
        "update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":text}}}})
    );
}

fn peer(name: &str) -> Result<()> {
    let init = read()?;
    assert_eq!(init["method"], "initialize");
    reply(
        &init["id"],
        json!({"protocolVersion":1,"agentInfo":{"name":name,"version":"1.2.3"},"agentCapabilities":{},"authMethods":[]}),
    );
    let open = read()?;
    assert_eq!(open["method"], "session/new");
    reply(&open["id"], json!({"sessionId":name}));
    let prompt = read()?;
    assert_eq!(prompt["method"], "session/prompt");
    assert_eq!(prompt["params"]["sessionId"], name);
    assert_eq!(prompt["params"]["prompt"][0]["text"], name);
    let file = std::path::PathBuf::from(env::var_os("OFFLINE_DELIVERIES").ok_or("log")?);
    let gate = file.with_extension("stopped");
    let mut log = fs::OpenOptions::new()
        .append(true)
        .create(true)
        .open(file)?;
    writeln!(log, "{name}")?;
    if name == "codex-acp" {
        println!(
            "{}",
            json!({"jsonrpc":"2.0","id":91,"method":"session/request_permission","params":{"sessionId":name,
            "toolCall":{"toolCallId":"edit","title":"Edit"},
            "options":[{"optionId":"allow","kind":"allow_once"},{"optionId":"no","kind":"reject_once"}]}})
        );
        assert_eq!(
            read()?,
            json!({"jsonrpc":"2.0","id":91,"result":{"outcome":{"outcome":"selected","optionId":"no"}}})
        );
        writeln!(log, "denied")?;
        println!(
            "{}",
            json!({"jsonrpc":"2.0","id":92,"method":"elicitation/create","params":{"sessionId":name,"mode":"form","message":"Length?",
            "requestedSchema":{"type":"object","properties":{"length":{"type":"string","enum":["short","long"]}}}}})
        );
        assert_eq!(
            read()?,
            json!({"jsonrpc":"2.0","id":92,"result":{"action":"accept","content":{"length":"short"}}})
        );
        writeln!(log, "answered")?;
        update(name, "waiting");
        assert_eq!(
            read()?,
            json!({"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":name}})
        );
        writeln!(log, "stopped")?;
        reply(&prompt["id"], json!({"stopReason":"cancelled"}));
        fs::write(gate, [])?;
    } else {
        update(name, "running");
        let start = Instant::now();
        while !gate.exists() && start.elapsed() < Duration::from_secs(30) {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(gate.exists());
        // These responses are also a barrier. Any stray queue, steer or
        // decision already sent to this process would be read here instead.
        println!(
            "{}",
            json!({"jsonrpc":"2.0","id":31,"method":"session/request_permission",
            "params":{"sessionId":name,"toolCall":{"toolCallId":"restricted","title":"Edit"},
            "options":[{"optionId":"allow","kind":"allow_once"}]}})
        );
        assert_eq!(
            read()?,
            json!({"jsonrpc":"2.0","id":31,"result":{"outcome":{"outcome":"cancelled"}}})
        );
        println!(
            "{}",
            json!({"jsonrpc":"2.0","id":32,"method":"elicitation/create",
            "params":{"sessionId":name,"mode":"form","message":"Length?",
            "requestedSchema":{"type":"object","properties":{"length":{"type":"string"}}}}})
        );
        assert_eq!(
            read()?,
            json!({"jsonrpc":"2.0","id":32,"result":{"action":"cancel"}})
        );
        writeln!(log, "restricted requests cancelled")?;
        update(name, "continued");
        reply(&prompt["id"], json!({"stopReason":"end_turn"}));
    }
    // Any additional prompt or reply is a failure, even after completion.
    if read().is_ok() {
        writeln!(log, "unexpected")?;
    }
    Ok(())
}

fn scope(catalog: &Value, provider: &str) -> Result<Value> {
    let entry = catalog["entries"]
        .as_array()
        .ok_or("catalog")?
        .iter()
        .find(|e| e["providerId"] == provider)
        .ok_or("configured provider missing")?;
    assert_eq!(entry["adapter"], "ready", "{entry}");
    assert_eq!(entry["installation"], "ready", "{entry}");
    for cap in ["permissions", "input", "queue"] {
        assert_eq!(entry["capabilities"][cap], provider == "codex");
    }
    Ok(
        json!({"host":catalog["query"]["host"],"worktreeId":"test","providerId":provider,"profileId":entry["profileId"],"sessionId":"same","attemptId":"a1"}),
    )
}

fn reject(client: &mut Client, scope: &Value, command: Value, expected: &str) -> Result<()> {
    client.send(
        7,
        "agent_host_submit",
        json!({"frame":{"protocolVersion":1,"scope":scope,"command":command}}),
    )?;
    assert_eq!(client.read()?, json!({"id":7,"error":expected}));
    Ok(())
}

pub(super) fn trace(client: &mut Client, catalog: &Value) -> Result<Vec<String>> {
    assert_eq!(catalog["entries"].as_array().ok_or("catalog")?.len(), 2);
    let rich = scope(catalog, "codex")?;
    let limited = scope(catalog, "claude")?;
    let mut wrong = rich.clone();
    wrong["profileId"] = limited["profileId"].clone();
    let start = json!({"kind":"start","mcpServers":[],"model":null});
    reject(client, &wrong, start.clone(), "unavailable")?;
    let turn = json!({"turnId":"t","submissionId":"s"});
    for (owner, name) in [(&limited, "claude-agent-acp"), (&rich, "codex-acp")] {
        client.submit(owner, start.clone())?;
        let ready = client.next(owner, 0)?;
        assert_eq!(ready["kind"], "ready");
        for cap in ["permissions", "input", "queue"] {
            assert_eq!(ready["capabilities"][cap], owner == &rich);
        }
        client.submit(
            owner,
            json!({"kind":"submit","mode":"send","turn":turn,"text":name,"attachments":[]}),
        )?;
        if owner == &limited {
            assert_eq!(client.next(owner, 1)?["update"]["delta"], "running");
            for mode in ["queue", "steer"] {
                reject(
                    client,
                    owner,
                    json!({"kind":"submit","mode":mode,"turn":{"turnId":"t","submissionId":"other"},"text":"blocked","attachments":[]}),
                    "unsupported",
                )?;
            }
        }
    }
    let permission = client.next(&rich, 1)?;
    assert_eq!(permission["update"]["kind"], "permissionRequested");
    let deny = json!({"kind":"permission","turn":turn,"requestId":permission["update"]["requestId"],"decision":"deny"});
    reject(client, &limited, deny.clone(), "stale")?;
    client.submit(&rich, deny.clone())?;
    assert_eq!(client.next(&rich, 2)?["update"]["decision"], "deny");
    reject(client, &rich, deny, "stale")?;
    let input = client.next(&rich, 3)?;
    assert_eq!(input["update"]["kind"], "inputRequested");
    client.submit(&rich,json!({"kind":"input","turn":turn,"requestId":input["update"]["requestId"],"answer":"short"}))?;
    assert_eq!(client.next(&rich, 4)?["update"]["kind"], "inputResolved");
    assert_eq!(client.next(&rich, 5)?["update"]["delta"], "waiting");
    client.submit(&rich, json!({"kind":"stop","turn":turn}))?;
    let cancelled = client.next(&rich, 6)?;
    let continued = client.next(&limited, 2)?;
    let completed = client.next(&limited, 3)?;
    Ok(vec![
        cancelled["update"]["reason"].as_str().ok_or("stop")?.into(),
        continued["update"]["delta"].as_str().ok_or("text")?.into(),
        completed["update"]["reason"]
            .as_str()
            .ok_or("completion")?
            .into(),
    ])
}

pub(super) fn verify(delivered: &[&str], desktop: &[String]) -> Result<()> {
    assert_eq!(
        delivered,
        [
            "claude-agent-acp",
            "codex-acp",
            "denied",
            "answered",
            "stopped",
            "restricted requests cancelled"
        ]
    );
    assert_eq!(desktop, ["cancelled", "continued", "endTurn"]);
    Ok(())
}
