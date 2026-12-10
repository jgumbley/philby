const PREFIX: &str = "\x1bP@kitty-cmd";
const TERMINATOR: &str = "\x1b\\";

pub fn encode_kitty_command(command_json: &str, depth: usize) -> String {
    let mut encoded = format!("{PREFIX}{command_json}{TERMINATOR}");
    for _ in 0..depth {
        encoded = format!(
            "\x1bPtmux;{}{TERMINATOR}",
            encoded.replace('\x1b', "\x1b\x1b")
        );
    }
    encoded
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_direct_and_nested_passthrough() {
        let direct = encode_kitty_command(r#"{"cmd":"ls"}"#, 0);
        assert_eq!(direct, "\x1bP@kitty-cmd{\"cmd\":\"ls\"}\x1b\\");
        let nested = encode_kitty_command(r#"{"cmd":"ls"}"#, 1);
        assert_eq!(
            nested,
            "\x1bPtmux;\x1b\x1bP@kitty-cmd{\"cmd\":\"ls\"}\x1b\x1b\\\x1b\\"
        );
    }
}
