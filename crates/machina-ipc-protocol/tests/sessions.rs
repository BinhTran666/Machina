use machina_ipc_protocol::*;
use serde_json::{Value, from_value, json, to_value};

const TRACE: &str = include_str!("../../../tests/compatibility/agent-sessions-v1.json");

#[test]
fn independent_traces_cover_catalog_commands_and_ordered_updates() -> Result<(), serde_json::Error>
{
    let traces: Value = serde_json::from_str(TRACE)?;
    let catalog: CatalogReply = from_value(traces["catalog"].clone())?;
    assert_eq!(catalog.entries[0].account, AccountState::SignedIn);
    assert_eq!(catalog.entries[0].adapter_account, AccountState::Unknown);
    assert_eq!(to_value(catalog)?, traces["catalog"]);
    for (name, count) in [("minimal", 3), ("rich", 15)] {
        let trace = &traces[name];
        let scope: SessionScope = from_value(trace["scope"].clone())?;
        let steps: Vec<Value> = from_value(trace["steps"].clone())?;
        let mut after = 0;
        for step in steps {
            let raw = json!({"protocolVersion":traces["protocolVersion"],"scope":trace["scope"],"command":step["command"]});
            let command: CommandFrame = from_value(raw.clone())?;
            assert_eq!(to_value(command)?, raw);
            for entry in from_value::<Vec<Value>>(step["events"].clone())? {
                let raw = json!({"protocolVersion":1,"scope":trace["scope"],"sequence":entry["sequence"],"event":entry["event"]});
                let frame: EventFrame = from_value(raw.clone())?;
                assert!(frame.is_next(&scope, after));
                after += 1;
                assert!(!frame.is_next(&scope, after));
                if name == "minimal" && after == 1 {
                    assert!(
                        matches!(frame.event, SessionEvent::Ready { capabilities, .. }
                        if capabilities == Capabilities::default())
                    );
                    let safe = to_value(frame)?;
                    assert!(safe["event"].get("extra").is_none());
                    assert!(safe["event"]["capabilities"].get("futureGrant").is_none());
                } else {
                    assert_eq!(to_value(frame)?, raw);
                }
            }
        }
        assert_eq!(after, count);
    }
    for raw in from_value::<Vec<Value>>(traces["additionalCommands"].clone())? {
        assert_eq!(to_value(from_value::<SessionCommand>(raw.clone())?)?, raw);
    }
    for raw in from_value::<Vec<Value>>(traces["additionalUpdates"].clone())? {
        assert_eq!(to_value(from_value::<TurnUpdate>(raw.clone())?)?, raw);
    }
    Ok(())
}

#[test]
fn reject_invalid_or_incompatible_mutations() -> Result<(), serde_json::Error> {
    let traces: Value = serde_json::from_str(TRACE)?;
    let valid = json!({"protocolVersion":1,"scope":traces["rich"]["scope"],"command":traces["rich"]["steps"][2]["command"]});
    assert!(from_value::<CommandFrame>(valid.clone()).is_ok());
    for (pointer, invalid) in [
        ("/protocolVersion", json!(2)),
        ("/scope/worktreeId", json!("")),
        ("/scope/host", json!({"kind":"wsl"})),
        ("/scope/host", json!({"kind":"windows","distro":"Ubuntu"})),
        ("/scope/profileId", json!("account@example.invalid")),
        ("/scope/profileId", json!(0)),
        ("/scope/attemptId", Value::Null),
        ("/command/turn/submissionId", json!(" ")),
        ("/command/requestId", json!("bad\nrequest")),
        ("/command/decision", json!("allowAlways")),
        ("/command/kind", json!("runShell")),
    ] {
        let mut bad = valid.clone();
        if let Some(value) = bad.pointer_mut(pointer) {
            *value = invalid;
        }
        assert!(from_value::<CommandFrame>(bad).is_err(), "{pointer}");
    }
    let mut bad = valid;
    bad["command"]["bypass"] = json!(true);
    assert!(from_value::<CommandFrame>(bad).is_err());
    assert!(from_value::<Capabilities>(json!({"steer":"yes"})).is_err());
    Ok(())
}

#[test]
fn ready_model_ignores_descriptive_additions_while_commands_stay_strict()
-> Result<(), serde_json::Error> {
    let traces: Value = serde_json::from_str(TRACE)?;
    let scope = &traces["rich"]["scope"];
    let ready_raw = json!({
        "protocolVersion": 1,
        "scope": scope,
        "sequence": 1,
        "event": {
            "kind": "ready",
            "capabilities": {},
            "model": { "modelId": "m", "effort": null, "displayName": "M" }
        }
    });
    let frame: EventFrame = from_value(ready_raw)?;
    assert!(matches!(
        &frame.event,
        SessionEvent::Ready {
            model: Some(ModelSelection { model_id, effort: None }),
            ..
        } if model_id.0.as_str() == "m"
    ));
    let serialized = to_value(frame)?;
    assert!(serialized["event"]["model"].get("displayName").is_none());

    for command in [
        json!({
            "kind": "selectModel",
            "model": { "modelId": "m", "effort": null, "displayName": "M" }
        }),
        json!({
            "kind": "start",
            "model": { "modelId": "m", "effort": null, "displayName": "M" },
            "mcpServers": []
        }),
    ] {
        let cmd_raw = json!({
            "protocolVersion": 1,
            "scope": scope,
            "command": command
        });
        assert!(from_value::<CommandFrame>(cmd_raw).is_err());
    }
    Ok(())
}

#[test]
fn narrowing_can_only_remove_authority() {
    let adapter = Capabilities {
        permissions: true,
        steer: true,
        ..Default::default()
    };
    let peer = Capabilities {
        permissions: true,
        queue: true,
        ..Default::default()
    };
    assert_eq!(
        adapter.intersect(peer),
        Capabilities {
            permissions: true,
            ..Default::default()
        }
    );
    assert_eq!(
        adapter.intersect(peer).intersect(Capabilities::default()),
        Capabilities::default()
    );
}

#[test]
fn host_session_snapshots_round_trip_strip_descriptive_fields_and_reject_invalid()
-> Result<(), serde_json::Error> {
    let traces: Value = serde_json::from_str(TRACE)?;
    for key in ["running", "awaitingAck", "cancelling"] {
        let raw = &traces["snapshots"][key];
        let snap: HostSessionSnapshot = from_value(raw.clone())?;
        assert_eq!(to_value(snap)?, *raw);
    }
    let idle_raw = &traces["snapshots"]["idle"];
    let idle: HostSessionSnapshot = from_value(idle_raw.clone())?;
    assert_eq!(idle.capabilities, Capabilities::default());
    assert!(idle.active_turn.is_none());
    let serialized = to_value(idle)?;
    assert!(serialized.get("extra").is_none());
    assert!(serialized["capabilities"].get("futureGrant").is_none());
    assert!(serialized["model"].get("displayName").is_none());

    let valid = traces["snapshots"]["running"].clone();
    for (pointer, invalid) in [
        ("/protocolVersion", json!(2)),
        ("/scope/worktreeId", json!("")),
        ("/activeTurn/state", json!("pendingApproval")),
        ("/activeTurn/turn/turnId", json!("")),
        ("/capabilities/steer", json!("yes")),
    ] {
        let mut bad = valid.clone();
        if let Some(slot) = bad.pointer_mut(pointer) {
            *slot = invalid;
        }
        assert!(from_value::<HostSessionSnapshot>(bad).is_err(), "{pointer}");
    }
    let mut missing_turn = valid;
    if let Some(obj) = missing_turn
        .pointer_mut("/activeTurn/turn")
        .and_then(Value::as_object_mut)
    {
        obj.remove("turnId");
    }
    assert!(from_value::<HostSessionSnapshot>(missing_turn).is_err());
    Ok(())
}
