use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    io::{self, Read, Write},
    time::{Duration, Instant},
};

pub fn install() -> Result<(), String> {
    crate::kitty_route::with_passthrough(install_at_depth)
}

pub fn install_at_depth(depth: usize) -> Result<(), String> {
    let raw = crate::terminal::RawMode::enter()?;
    let result = install_commands(depth);
    let restored = raw.restore();
    result.and(restored)
}

fn install_commands(depth: usize) -> Result<(), String> {
    let id = current_window(request(depth, "ls", json!({"self": true}))?)?;
    request(
        depth,
        "load-config",
        json!({"override": [
            format!("map=--when-focus-on id:{id} cmd+alt+right send_key ctrl+end"),
            format!("map=--when-focus-on id:{id} cmd+alt+left send_key ctrl+home")
        ]}),
    )?;
    Ok(())
}

fn request(depth: usize, cmd: &str, payload: Value) -> Result<Value, String> {
    let command =
        json!({"cmd": cmd, "version": [0,43,1], "no_response": false, "payload": payload});
    let wire = encode_kitty_command(&command.to_string(), depth);
    io::stdout()
        .write_all(wire.as_bytes())
        .map_err(|e| e.to_string())?;
    io::stdout().flush().map_err(|e| e.to_string())?;
    await_response(cmd)
}

fn await_response(cmd: &str) -> Result<Value, String> {
    let deadline = Instant::now() + Duration::from_secs(3);
    let mut received = Vec::new();
    loop {
        receive(&mut received, cmd, deadline)?;
        if let Some(response) = response_bytes(&received) {
            return parse_response(response, cmd);
        }
    }
}

fn receive(received: &mut Vec<u8>, cmd: &str, deadline: Instant) -> Result<(), String> {
    let remaining = deadline
        .checked_duration_since(Instant::now())
        .ok_or_else(|| format!("Kitty {cmd} timed out waiting for a response"))?;
    if crate::terminal::readable(remaining)? {
        read_chunk(received, cmd)?;
    }
    Ok(())
}

fn read_chunk(received: &mut Vec<u8>, cmd: &str) -> Result<(), String> {
    let mut chunk = [0; 4096];
    let count = io::stdin().read(&mut chunk).map_err(|e| e.to_string())?;
    if count == 0 {
        return Err(format!("Kitty {cmd} failed: terminal input ended"));
    }
    if chunk[..count].contains(&3) {
        return Err("Kitty navigation setup cancelled with Ctrl+C".into());
    }
    received.extend_from_slice(&chunk[..count]);
    Ok(())
}

fn response_bytes(received: &[u8]) -> Option<&[u8]> {
    let start = received
        .windows(PREFIX.len())
        .position(|bytes| bytes == PREFIX.as_bytes())?
        + PREFIX.len();
    let remaining = &received[start..];
    let end = remaining
        .windows(TERMINATOR.len())
        .position(|bytes| bytes == TERMINATOR.as_bytes())?;
    Some(&remaining[..end])
}

fn parse_response(bytes: &[u8], cmd: &str) -> Result<Value, String> {
    let response: Value = serde_json::from_slice(bytes)
        .map_err(|_| format!("Kitty {cmd} failed: invalid response"))?;
    if response.get("ok") != Some(&Value::Bool(true)) {
        let error = response
            .get("error")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or("missing success acknowledgement");
        return Err(format!("Kitty {cmd} failed: {error}"));
    }
    Ok(response.get("data").cloned().unwrap_or(Value::Null))
}

#[derive(Deserialize)]
struct OsWindow {
    tabs: Vec<Tab>,
}
#[derive(Deserialize)]
struct Tab {
    windows: Vec<Window>,
}
#[derive(Deserialize)]
struct Window {
    id: Value,
    #[serde(default)]
    is_self: bool,
}

fn current_window(data: Value) -> Result<u64, String> {
    let listing = data
        .as_str()
        .ok_or("Kitty returned an invalid window listing")?;
    let listing: Vec<OsWindow> =
        serde_json::from_str(listing).map_err(|_| "Kitty returned an invalid window listing")?;
    let windows: Vec<_> = listing
        .into_iter()
        .flat_map(|window| window.tabs)
        .flat_map(|tab| tab.windows)
        .filter(|window| window.is_self)
        .collect();
    if windows.len() != 1 {
        return Err("Kitty did not identify exactly one current window".into());
    }
    windows[0]
        .id
        .as_u64()
        .filter(|id| *id <= 9_007_199_254_740_991)
        .ok_or_else(|| "Kitty did not identify exactly one current window".into())
}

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
