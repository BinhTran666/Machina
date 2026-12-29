use std::process::Command;

pub fn bad_unsafe() {
    // ruleid: machina-no-rust-unsafe-block
    unsafe {
        let _x = 1;
    }
}

pub fn safe_rust() -> i32 {
    // ok: machina-no-rust-unsafe-block
    42
}

pub fn risky_shell() -> Command {
    // ruleid: machina-no-rust-shell-command
    Command::new("sh")
}

pub fn safe_exec() -> Command {
    // ok: machina-no-rust-shell-command
    Command::new("git")
}

pub fn untyped_payload(params: &mut serde_json::Value) {
    const DYNAMIC_KEY: &str = "customField";
    // ruleid: machina-no-rust-literal-field-lookup
    let _ = params["udpate"];
    // ruleid: machina-no-rust-literal-field-lookup
    let _ = params.get("sessionID");
    // ruleid: machina-no-rust-literal-field-lookup
    let _ = params.get_mut("sessionID");
    // ruleid: machina-no-rust-literal-field-lookup
    let _ = params.pointer("/session/id");
    // ok: machina-no-rust-literal-field-lookup
    let _ = &params[DYNAMIC_KEY];
    // ok: machina-no-rust-literal-field-lookup
    let _ = params.get(DYNAMIC_KEY);
    // ruleid: machina-no-rust-untyped-json-macro
    let _ = json!({ "method": "any/method" });
    // ruleid: machina-no-rust-untyped-json-macro
    let _ = serde_json::json!({ "ok": true });
    // ok: machina-no-rust-untyped-json-macro
    let _ = serde_json::to_vec(&42u8);
}
