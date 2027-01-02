use serde_json::{Value, json};
use std::{
    env, fs,
    io::{self, Write},
    path::Path,
    process,
};

const SECRET: &str = "SENTINEL private@example.invalid https://example.invalid/auth?token=HIDDEN";

pub(super) fn dispatch() -> io::Result<()> {
    let exe = env::current_exe()?;
    let Some(role) = exe
        .file_stem()
        .and_then(|s| s.to_str())
        .and_then(|s| s.strip_prefix("fixture-"))
    else {
        return Ok(());
    };
    let Some((agent, mode)) = role.split_once('-') else {
        process::exit(90)
    };
    let state = exe.with_extension("signed-in");
    let args = env::args().skip(1).collect::<Vec<_>>();
    let args = args.iter().map(String::as_str).collect::<Vec<_>>();
    let signed_in = state.exists();
    let broken = mode == "broken";
    match (agent, args.as_slice()) {
        ("fifth", ["--help"]) => println!("  --stdio  Run the protocol"),
        ("fifth", ["--stdio"]) => super::live::serve(mode)?,
        (_, ["--version"]) => {
            eprintln!("{SECRET}");
            if mode == "badver" {
                println!("incompatible {SECRET}");
            } else {
                println!(
                    "{}",
                    match agent {
                        "codex" => "codex-cli 0.180.0",
                        "claude" => "2.1.357 (Claude Code)",
                        "opencode" => "2.4.1-1.19.4",
                        _ => "1.6.4",
                    }
                );
            }
        }
        ("agy", ["login", "--help"]) if mode != "legacy" => println!("  --status  Check status"),
        ("agy" | "opencode", ["acp", "--help"]) if mode != "legacy" => {
            println!("Usage: {agent} acp")
        }
        ("codex", ["login", "status"])
        | ("agy", ["login", "--status"])
        | ("claude", ["auth", "status", "--json"]) => {
            if broken {
                eprintln!("{SECRET}");
                process::exit(1);
            }
            match agent {
                "claude" => println!("{}", json!({"loggedIn":signed_in,"email":SECRET})),
                "codex" if signed_in => eprintln!("Logged in using API key - {SECRET}"),
                "agy" if signed_in => println!("Signed in as {SECRET}"),
                _ => eprintln!("Not logged in"),
            }
            process::exit(i32::from(!signed_in));
        }
        ("codex" | "agy", ["login"]) | ("opencode" | "claude", ["auth", "login"]) => {
            fs::write(state, b"synthetic")?;
        }
        ("codex" | "claude", []) | ("agy" | "opencode", ["acp"]) if mode.starts_with("live") => {
            super::live::serve(mode)?
        }
        ("codex" | "claude", []) | ("agy" | "opencode", ["acp"]) => handshake(agent, mode)?,
        _ => process::exit(91),
    }
    process::exit(0);
}

pub(super) fn read() -> io::Result<Value> {
    let mut line = String::new();
    io::stdin().read_line(&mut line)?;
    Ok(serde_json::from_str(&line)?)
}

fn handshake(agent: &str, mode: &str) -> io::Result<()> {
    let request = read()?;
    assert_eq!(request["jsonrpc"], "2.0");
    assert_eq!(request["method"], "initialize");
    assert_eq!(request["id"], 1);
    assert_eq!(request["params"]["protocolVersion"], 1);
    assert_eq!(request["params"]["clientCapabilities"], json!({}));
    assert!(!Path::new("Cargo.toml").exists());
    eprintln!("{SECRET}");
    let name = match agent {
        "claude" => "claude-agent-acp",
        "codex" => "codex-acp",
        _ => agent,
    };
    let mut reply = json!({"jsonrpc":"2.0","id":1,"result":{
        "protocolVersion":1,
        "agentCapabilities":{"loadSession":true},
        "agentInfo":{"name":name,"version":"1.2.3","title":SECRET},
        "authMethods":[{"id":SECRET,"name":SECRET}]
    }});
    match mode {
        "broken" => reply["result"]["protocolVersion"] = json!(2),
        "mismatch" => reply["result"]["agentInfo"]["name"] = json!("opencode"),
        "wrong" => reply["id"] = json!(2),
        "string" => reply["id"] = json!("1"),
        "rpc" => reply["jsonrpc"] = json!("1.0"),
        "mixed" => reply["error"] = json!({"code":-32000,"message":SECRET}),
        "invalid" => reply["result"]["agentCapabilities"] = json!("invalid"),
        "secret" => reply["result"]["agentInfo"] = json!({"name":SECRET,"version":SECRET}),
        "auth" => reply = json!({"jsonrpc":"2.0","id":1,"error":{"code":-32000,"message":SECRET}}),
        "malformed" => {
            println!("{{{SECRET}");
            return Ok(());
        }
        "partial" => {
            print!("{reply}");
            return Ok(());
        }
        "large" => {
            println!("{}", "a".repeat(262145));
            return Ok(());
        }
        "exit" => return Ok(()),
        "stall" => {
            let _eof = read();
            return Ok(());
        }
        _ => {
            println!(
                "{}",
                json!({"jsonrpc":"2.0","id":"permission","method":"session/request_permission",
                "params":{"sessionId":"test","toolCall":{"toolCallId":"t"},"options":[{"optionId":"yes","name":SECRET,"kind":"allow_once"}]}})
            );
            io::stdout().flush()?;
            assert_eq!(
                read()?,
                json!({"jsonrpc":"2.0","id":"permission","result":{"outcome":{"outcome":"cancelled"}}})
            );
        }
    }
    println!("{reply}");
    Ok(())
}
