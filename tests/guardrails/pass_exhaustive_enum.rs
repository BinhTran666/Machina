pub enum Mode {
    Read,
    Write,
    Delete,
}

pub fn rank(mode: Mode) -> u8 {
    match mode {
        Mode::Read => 1,
        Mode::Write => 2,
        Mode::Delete => 3,
    }
}
