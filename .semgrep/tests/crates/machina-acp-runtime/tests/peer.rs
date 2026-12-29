fn check_request(frame: &serde_json::Value) {
    // ok: machina-no-rust-literal-field-lookup
    let method = &frame["method"];
    // ok: machina-no-rust-untyped-json-macro
    let _ = serde_json::json!({ "expected": method });
}
