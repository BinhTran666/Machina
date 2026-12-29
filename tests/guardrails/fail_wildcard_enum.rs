pub enum Mode {
    Read,
    Write,
    Delete,
}

pub fn rank(mode: Mode) -> u8 {
    match mode {
        Mode::Read => 1,
        _ => 0,
    }
}
