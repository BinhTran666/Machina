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
