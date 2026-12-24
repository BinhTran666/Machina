use machina_ipc_protocol::ShellInfo;

#[test]
fn first_shell_payload_remains_readable() -> Result<(), serde_json::Error> {
    let fixture = include_str!("../../../tests/compatibility/shell-info-v1.json");
    let info = serde_json::from_str::<ShellInfo>(fixture)?;
    assert_eq!(info.protocol_version, 1);
    assert_eq!(info.os, "linux");
    assert_eq!(info.arch, "aarch64");
    assert_eq!(
        serde_json::to_value(info)?,
        serde_json::from_str::<serde_json::Value>(fixture)?
    );
    Ok(())
}
