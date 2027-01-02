//! Independent ACP failure peer, activated only by the example's --interrupt mode.
use super::{Client, Result};
use serde_json::{Value, json};
use std::{
    fs,
    io::{self, BufRead, Write},
    path::Path,
    time::{Duration, Instant},
};

pub(super) fn peer(gate: &Path, mut log: fs::File) -> Result<()> {
    for line in io::stdin().lock().lines() {
        let request: Value = serde_json::from_str(&line?)?;
        let id = &request["id"];
        let result = match request["method"].as_str() {
            Some("initialize") => {
                json!({"protocolVersion":1,"agentInfo":{"name":"opencode","version":"1.2.3"},"agentCapabilities":{},"authMethods":[]})
            }
            Some("session/new") => json!({"sessionId":"offline"}),
            Some("session/prompt") => {
                match request["params"]["prompt"][0]["text"].as_str() {
                    Some("first") => writeln!(log, "first")?,
                    Some("second") => {
                        writeln!(log, "second")?;
                        println!(
                            "{}",
                            json!({"jsonrpc":"2.0","id":"approval","method":"session/request_permission",
                            "params":{"sessionId":"offline","toolCall":{"toolCallId":"tool","title":"Edit note"},
                            "options":[{"optionId":"yes","kind":"allow_once","name":"Once"},{"optionId":"no","kind":"reject_once","name":"Deny"}]}})
                        );
                        let start = Instant::now();
                        while !gate.exists() && start.elapsed() < Duration::from_secs(20) {
                            std::thread::sleep(Duration::from_millis(10));
                        }
                    }
                    _ => writeln!(log, "unexpected")?,
                }
                return Ok(());
            }
            _ => return Err("unexpected request".into()),
        };
        println!("{}", json!({"jsonrpc":"2.0","id":id,"result":result}));
    }
    Ok(())
}

pub(super) fn trace(
    client: &mut Client,
    scope: &mut Value,
    gate: &Path,
    reload: bool,
) -> Result<Vec<String>> {
    let mut observed = Vec::new();
    for text in ["first", "second"] {
        scope["sessionId"] = json!(text);
        let start = json!({"kind":"start","model":null,"mcpServers":[]});
        client.submit(scope, start.clone())?;
        assert_eq!(client.next(scope, 0)?["kind"], "ready");
        let turn = json!({"turnId":text,"submissionId":text});
        let send = json!({"kind":"submit","turn":turn,"mode":"send","attachments":[],"text":text});
        client.submit(scope, send.clone())?;
        let mut cursor = 1;
        let mut decision = None;
        if text == "second" {
            let event = client.next(scope, 1)?;
            let update = &event["update"];
            assert_eq!(update["kind"], "permissionRequested");
            observed.push(update["kind"].as_str().ok_or("permission")?.to_owned());
            decision = Some(
                json!({"kind":"permission","turn":turn,"requestId":update["requestId"],"decision":"allowOnce"}),
            );
            client.submit(scope,json!({"kind":"submit","mode":"queue","turn":{"turnId":"t3","submissionId":"s3"},"text":"unexpected","attachments":[]}))?;
            let queued = client.next(scope, 2)?;
            observed.push(
                queued["update"]["state"]
                    .as_str()
                    .ok_or("delivery")?
                    .to_owned(),
            );
            cursor = 3;
            if reload {
                let previous = scope.clone();
                scope["attemptId"] = json!("a2");
                assert_eq!(
                    client.submit(scope, json!({"kind":"resume","after":cursor}))?,
                    Value::Null
                );
                for target in [&previous, &*scope] {
                    client.send(
                        8,
                        "agent_host_submit",
                        json!({"frame":{"protocolVersion":1,"scope":target,"command":decision}}),
                    )?;
                    assert_eq!(client.read()?, json!({"id":8,"error":"stale"}));
                }
                cursor = 0;
            }
            fs::write(gate, [])?;
        }
        client.send(
            5,
            "agent_host_next",
            json!({"scope":scope,"after":cursor,"requestId":"loss"}),
        )?;
        let result = client.read()?;
        assert_eq!(result, json!({"id":5,"error":"interrupted"}));
        observed.push(result["error"].as_str().ok_or("loss")?.to_owned());
        if let Some(decision) = decision {
            assert!(client.submit(scope, decision).is_err());
        }
        assert!(client.submit(scope, send).is_err());
        assert!(client.submit(scope, start).is_err());
        let mut fresh = scope.clone();
        fresh["attemptId"] = json!("cold");
        client.send(6,"agent_host_submit",json!({"frame":{"protocolVersion":1,"scope":fresh,"command":{"kind":"resume","after":cursor}}}))?;
        assert_eq!(client.read()?, json!({"id":6,"error":"unsupported"}));
    }
    Ok(observed)
}
