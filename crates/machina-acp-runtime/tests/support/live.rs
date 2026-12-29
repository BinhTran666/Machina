//! Independent scripted ACP peer. Assertions here check actual stdin, not driver internals.
use super::peer::read;
use serde_json::{Value, json};
use std::{io, path::Path};

fn result(id: u64, value: Value) {
    println!("{}", json!({"jsonrpc":"2.0","id":id,"result":value}));
}

fn update(value: Value) {
    println!(
        "{}",
        json!({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"peer-7","update":value}})
    );
}

fn models(current: &str) -> Value {
    json!([{"type":"select","id":"engine","name":"Model","category":"model","currentValue":current,
    "options":[{"name":"Group","group":"g","options":[{"name":"Small","value":"small"},{"name":"Large","value":"large"}]}]}])
}

fn permission() {
    println!(
        "{}",
        json!({"jsonrpc":"2.0","id":"req","method":"session/request_permission",
        "params":{"sessionId":"peer-7","toolCall":{"toolCallId":"t","title":"Edit note"},
        "options":[{"kind":"allow_always","name":"Always","optionId":"unsafe"},
        {"kind":"reject_once","name":"Deny","optionId":"no"},{"kind":"allow_once","name":"Once","optionId":"ok"}]}})
    );
}

fn exercise_tools(cwd: &str) -> io::Result<()> {
    update(json!({"sessionUpdate":"vendor_extension"}));
    update(json!({"sessionUpdate":"agent_message_chunk","content":{"type":"vendor_attachment"}}));
    update(
        json!({"sessionUpdate":"config_option_update","configOptions":[
            {"type":"select","id":"engine","name":"Model","category":"model",
             "currentValue":"large","options":[{"name":"Large","value":"large"}]}
        ]}),
    );
    update(
        json!({"sessionUpdate":"plan","entries":[{"content":"Check","priority":"high","status":"pending"}]}),
    );
    update(
        json!({"sessionUpdate":"tool_call","toolCallId":"t","title":"Inspect","status":"in_progress",
        "rawInput":{"secret":"SENTINEL"},"content":[{"type":"diff","path":Path::new(cwd).join("note.txt"),"oldText":null,"newText":"hello"}]}),
    );
    permission();
    assert_eq!(
        read()?,
        json!({"jsonrpc":"2.0","id":"req","result":{"outcome":{"outcome":"selected","optionId":"no"}}})
    );
    update(
        json!({"sessionUpdate":"tool_call_update","toolCallId":"t","status":"completed",
        "content":[{"type":"content","content":{"type":"text","text":"Skipped"}}]}),
    );
    update(json!({"sessionUpdate":"tool_call_update","toolCallId":"t","status":"in_progress"}));
    update(
        json!({"sessionUpdate":"tool_call_update","toolCallId":"t","status":"completed","content":[]}),
    );
    println!(
        "{}",
        json!({"jsonrpc":"2.0","id":41,"method":"elicitation/create",
      "params":{"sessionId":"peer-7","mode":"form","message":"Length?",
        "requestedSchema":{"type":"object","properties":{"length":{"type":"string","enum":["short","long"]}}}}})
    );
    assert_eq!(
        read()?,
        json!({"jsonrpc":"2.0","id":41,"result":{"action":"accept","content":{"length":"short"}}})
    );
    println!(
        "{}",
        json!({"jsonrpc":"2.0","id":43,"method":"elicitation/create",
      "params":{"sessionId":"peer-7","mode":"form","message":"Optional note?",
        "requestedSchema":{"type":"object","properties":{"note":{"type":"string"}}}}})
    );
    assert_eq!(
        read()?,
        json!({"jsonrpc":"2.0","id":43,"result":{"action":"decline"}})
    );
    println!(
        "{}",
        json!({"jsonrpc":"2.0","id":42,"method":"fs/write_text_file","params":{"sessionId":"peer-7"}})
    );
    assert_eq!(
        read()?,
        json!({"jsonrpc":"2.0","id":42,"error":{"code":-32601,"message":"Method not found"}})
    );
    result(3, json!({"stopReason":"end_turn"}));
    Ok(())
}

fn stopping(mode: &str) -> io::Result<()> {
    permission();
    assert_eq!(
        read()?,
        json!({"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":"peer-7"}})
    );
    assert_eq!(
        read()?,
        json!({"jsonrpc":"2.0","id":"req","result":{"outcome":{"outcome":"cancelled"}}})
    );
    match mode {
        "live-stall" => {
            let _eof = read();
        }
        "live-late" => result(3, json!({"stopReason":"end_turn"})),
        _ => {
            update(json!({"sessionUpdate":"tool_call_update","toolCallId":"t","status":"failed"}));
            result(3, json!({"stopReason":"cancelled"}));
        }
    }
    Ok(())
}

fn reconnected() -> io::Result<()> {
    // The first message after resume must be the user's new prompt. Never
    // repeat the earlier prompt, approval, or cancellation.
    let frame = read()?;
    assert_eq!(
        frame,
        json!({
            "jsonrpc":"2.0", "id":3, "method":"session/prompt",
            "params":{"sessionId":"peer-7","prompt":[{"type":"text","text":"new work"}]}
        })
    );
    permission();
    assert_eq!(
        read()?,
        json!({
            "jsonrpc":"2.0","id":"req","result":{"outcome":{"outcome":"selected","optionId":"ok"}}
        })
    );
    result(3, json!({"stopReason":"end_turn"}));
    Ok(())
}

fn rich() -> io::Result<()> {
    let auth = read()?;
    assert_eq!(
        auth,
        json!({"jsonrpc":"2.0","id":2,"method":"authenticate","params":{"methodId":"existing"}})
    );
    result(2, json!({}));
    let new = read()?;
    assert_eq!(new["method"], "session/new");
    assert_eq!(
        new["params"]["mcpServers"],
        json!([{"type":"http","url":"https://tools.invalid","name":"tools","headers":[]}])
    );
    result(
        3,
        json!({"sessionId":"peer-7","configOptions":models("small")}),
    );
    let select = read()?;
    assert_eq!(
        select,
        json!({"jsonrpc":"2.0","id":4,"method":"session/set_config_option","params":{"sessionId":"peer-7","configId":"engine","value":"large"}})
    );
    result(4, json!({"configOptions":models("large")}));
    let prompt = read()?;
    assert_eq!(prompt["method"], "session/prompt");
    assert_eq!(
        prompt["params"]["prompt"],
        json!([
            {"type":"text","text":"$(do-nothing) & | ;\nsecond line"},
            {"type":"image","mimeType":"image/png","data":"AQID"},
            {"type":"resource","resource":{"uri":"file:///note","text":"hello"}}
        ])
    );
    result(5, json!({"stopReason":"max_tokens"}));
    Ok(())
}

fn capabilities(mode: &str) -> Value {
    let caps = if matches!(
        mode,
        "live-rich" | "live-load" | "live-resume" | "live-reconnect"
    ) {
        json!({"loadSession":true,"sessionCapabilities":{"resume":{}},"mcpCapabilities":{"http":true},
        "promptCapabilities":{"image":true,"embeddedContext":true}})
    } else {
        json!({})
    };
    json!({"protocolVersion":1,"agentCapabilities":caps,
        "authMethods":[{"id":"existing","name":"Use existing"},{"id":"terminal","name":"Interactive","type":"terminal"}]})
}

fn multi_model() -> io::Result<()> {
    let two_models = |current: &str| {
        json!([
            {"type":"select","id":"primary","name":"Model","category":"model","currentValue":current,
             "options":[{"name":"Small","value":"small"},{"name":"Large","value":"large"}]},
            {"type":"select","id":"secondary","name":"Fallback","category":"model","currentValue":"mini",
             "options":[{"name":"Mini","value":"mini"}]}
        ])
    };
    result(
        2,
        json!({"sessionId":"peer-7","configOptions":two_models("small")}),
    );
    let select = read()?;
    assert_eq!(
        select,
        json!({"jsonrpc":"2.0","id":3,"method":"session/set_config_option",
               "params":{"sessionId":"peer-7","configId":"primary","value":"large"}})
    );
    result(3, json!({"configOptions":two_models("large")}));
    Ok(())
}

fn slow_model(cwd: &str) -> io::Result<()> {
    result(
        2,
        json!({"sessionId":"peer-7","configOptions":models("small")}),
    );
    let select = read()?;
    assert_eq!(
        select,
        json!({"jsonrpc":"2.0","id":3,"method":"session/set_config_option",
               "params":{"sessionId":"peer-7","configId":"engine","value":"large"}})
    );
    std::fs::write(Path::new(cwd).join("model-received"), b"ok")?;
    // Wait for EOF; abandoning select_model must retire the peer without another request.
    assert!(read().is_err());
    Ok(())
}

pub(super) fn serve(mode: &str) -> io::Result<()> {
    let init = read()?;
    assert_eq!(init["method"], "initialize");
    assert_eq!(init["params"]["protocolVersion"], 1);
    if mode == "live-auth" && init["params"]["clientCapabilities"] == json!({}) {
        // The independent diagnostic never opens a session or advertises forms.
        result(1, json!({"protocolVersion": 1, "agentCapabilities": {}}));
        return Ok(());
    }
    assert_eq!(
        init["params"]["clientCapabilities"],
        json!({"elicitation":{"form":{}}})
    );
    result(1, capabilities(mode));
    if mode == "live-rich" {
        return rich();
    }
    let new = read()?;
    assert_eq!(new["id"], 2);
    let cwd = new["params"]["cwd"].as_str().unwrap_or("");
    assert!(Path::new(cwd).is_absolute());
    assert_eq!(new["params"]["mcpServers"], json!([]));
    if matches!(mode, "live-load" | "live-resume" | "live-reconnect") {
        assert_eq!(new["params"]["sessionId"], "peer-7");
        if mode == "live-load" {
            assert_eq!(new["method"], "session/load");
            update(
                json!({"sessionUpdate":"user_message_chunk","content":{"type":"text","text":"old"}}),
            );
        } else {
            assert_eq!(new["method"], "session/resume");
        }
        result(2, json!({}));
        if mode == "live-reconnect" {
            return reconnected();
        }
        return Ok(());
    }
    assert_eq!(new["method"], "session/new");
    if mode == "live-auth" {
        println!(
            "{}",
            json!({"jsonrpc":"2.0","id":2,"error":{"code":-32000,"message":"SENTINEL secret"}})
        );
        return Ok(());
    }
    update(json!({"sessionUpdate":"available_commands_update","availableCommands":[]}));
    if mode == "live-wrong-start" {
        result(2, json!({"sessionId":"other"}));
        return Ok(());
    }
    if mode == "live-multi-model" {
        return multi_model();
    }
    if mode == "live-slow-model" {
        return slow_model(cwd);
    }
    result(2, json!({"sessionId":"peer-7"}));
    for (id, prompt, reply) in [(3, "first", "one"), (4, "second", "two")] {
        let frame = read()?;
        assert_eq!(
            frame,
            json!({"jsonrpc":"2.0","id":id,"method":"session/prompt","params":{"sessionId":"peer-7","prompt":[{"type":"text","text":prompt}]}})
        );
        match mode {
            "live-tools" => return exercise_tools(cwd),
            "live-cancel" | "live-stall" | "live-late" => return stopping(mode),
            "live-bad-id" => result(999, json!({"stopReason":"end_turn"})),
            "live-bad-session" => println!(
                "{}",
                json!({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"other","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"wrong"}}}})
            ),
            "live-malformed" => println!("{{SENTINEL"),
            "live-bad-tag" => {
                update(json!({"sessionUpdate":0,"content":{"type":"text","text":"invalid"}}));
                result(id, json!({"stopReason":"end_turn"}));
            }
            "live-bad-chunk" => {
                update(
                    json!({"sessionUpdate":"agent_message_chunk","content":{"tyep":"text","text":"lost"}}),
                );
                result(id, json!({"stopReason":"end_turn"}));
            }
            "live-bad-options" => {
                update(json!({"sessionUpdate":"config_option_update","configOption":[]}));
                result(id, json!({"stopReason":"end_turn"}));
            }
            "live-exit" => return Ok(()),
            "live-bad-stop" => result(id, json!({"stopReason":"success"})),
            "live-refusal" => result(id, json!({"stopReason":"refusal"})),
            "live-max" => result(id, json!({"stopReason":"max_turn_requests"})),
            _ => {
                update(
                    json!({"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":reply}}),
                );
                result(id, json!({"stopReason":"end_turn"}));
                continue;
            }
        }
        return Ok(());
    }
    Ok(())
}
