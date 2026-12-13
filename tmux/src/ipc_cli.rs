use serde_json::{json, Map, Value};
use std::{
    env, fs,
    io::{self, BufRead, BufReader, IsTerminal, Read, Write},
    os::unix::net::UnixStream,
    path::{Path, PathBuf},
    process::{self, Command},
    time::Duration,
};

use crate::{
    pane_run::{decode_base64url, editor_document, encode_base64url},
    tmux::{frame_socket, short_hash, show_editor_pane},
};

pub(crate) fn non_empty_env(key: &str) -> Option<String> {
    env::var(key).ok().filter(|v| !v.is_empty())
}

pub(crate) fn root_and_frames() -> (PathBuf, PathBuf) {
    let root = non_empty_env("PHILBY_ROOT")
        .map(PathBuf::from)
        .unwrap_or_else(|| env::current_dir().unwrap_or_default());
    let frames = non_empty_env("PHILBY_FRAMES_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| root.join("frames"));
    (root, frames)
}

fn valid_id_char(byte: u8) -> bool {
    byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-'
}

pub(crate) fn validate_frame_id(value: &str) -> Result<String, String> {
    let bytes = value.as_bytes();
    let starts_ok = bytes
        .first()
        .is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit());
    if !starts_ok || bytes.len() > 64 || !bytes.iter().copied().all(valid_id_char) {
        return Err(
            "Frame ID must be 1–64 lowercase letters, digits or hyphens, beginning with a letter or digit"
                .into(),
        );
    }
    Ok(value.to_string())
}

pub(crate) fn resolve_frame_id(dest: Option<&str>, command: &str) -> Result<String, String> {
    let raw = dest
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| non_empty_env("id"))
        .or_else(|| non_empty_env("PHILBY_FRAME"))
        .ok_or_else(|| format!("Supply id=<frame> for {command}, or run from a frame"))?;
    validate_frame_id(&raw)
}

pub(crate) fn ipc_request(socket: &Path, command: &Value) -> Result<Value, String> {
    let mut stream = UnixStream::connect(socket).map_err(|e| e.to_string())?;
    let timeout = Some(Duration::from_secs(15));
    let _ = stream.set_read_timeout(timeout);
    let _ = stream.set_write_timeout(timeout);
    let payload = format!("{command}\n");
    stream
        .write_all(payload.as_bytes())
        .map_err(|e| e.to_string())?;
    let mut line = String::new();
    BufReader::new(stream)
        .read_line(&mut line)
        .map_err(|e| e.to_string())?;
    if !line.ends_with('\n') {
        return Err("Frame closed before acknowledgement".into());
    }
    let parsed: Value = serde_json::from_str(line.trim()).map_err(|e| e.to_string())?;
    if let Some(error) = parsed.get("error").and_then(Value::as_str) {
        return Err(error.to_string());
    }
    Ok(parsed.get("value").cloned().unwrap_or(Value::Null))
}

pub(crate) fn print_json(value: &Value) -> Result<(), String> {
    let text = serde_json::to_string_pretty(value).map_err(|e| e.to_string())?;
    println!("{text}");
    Ok(())
}

fn parse_pane_log() -> Result<Option<bool>, String> {
    match non_empty_env("PANE_LOG").as_deref() {
        None => Ok(None),
        Some("0") => Ok(Some(false)),
        Some("1") => Ok(Some(true)),
        Some(_) => Err("Supply PANE_LOG=0 or PANE_LOG=1".into()),
    }
}

pub fn run_pane_start(dest: Option<&str>) -> Result<(), String> {
    let id = resolve_frame_id(dest, "pane-start")?;
    let (_, frames) = root_and_frames();
    let logging = parse_pane_log()?;
    let mut op = Map::new();
    op.insert("op".into(), Value::String("pane-start".into()));
    if let Some(name) = non_empty_env("PANE") {
        op.insert("name".into(), Value::String(name));
    }
    if let Some(target) = non_empty_env("TARGET") {
        op.insert("target".into(), Value::String(target));
    }
    let source = non_empty_env("PANE_SOURCE").unwrap_or_else(|| "frame".into());
    op.insert("source".into(), Value::String(source));
    if let Some(flag) = logging {
        op.insert("logging".into(), Value::Bool(flag));
    }
    let value = ipc_request(&frame_socket(&frames, &id), &Value::Object(op))?;
    print_json(&value)
}

fn display_pane(pane: &Value) -> Value {
    let source = pane.get("source").and_then(Value::as_str).unwrap_or("");
    let target = pane.get("target").and_then(Value::as_str).unwrap_or("");
    let Some(file) = editor_document(source, target) else {
        return pane.clone();
    };
    let name = Path::new(&file)
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| file.clone());
    let mut obj = pane.as_object().cloned().unwrap_or_default();
    obj.insert("name".into(), Value::String(name));
    obj.insert("target".into(), Value::String("edit".into()));
    obj.insert("file".into(), Value::String(file));
    Value::Object(obj)
}

pub(crate) fn fetch_panes(socket: &Path) -> Result<Vec<Value>, String> {
    let value = ipc_request(socket, &json!({ "op": "pane-list" }))?;
    Ok(value.as_array().cloned().unwrap_or_default())
}

pub fn run_pane_list(dest: Option<&str>) -> Result<(), String> {
    let id = resolve_frame_id(dest, "pane-list")?;
    let (_, frames) = root_and_frames();
    let panes = fetch_panes(&frame_socket(&frames, &id))?;
    let display: Vec<Value> = panes.iter().map(display_pane).collect();
    print_json(&Value::Array(display))
}

fn matches_selector(pane: &Value, shown: &Value, selector: &str) -> bool {
    shown.get("name").and_then(Value::as_str) == Some(selector)
        || pane.get("pane").and_then(Value::as_str) == Some(selector)
}

pub fn run_pane_stop(dest: Option<&str>) -> Result<(), String> {
    let id = resolve_frame_id(dest, "pane-stop")?;
    let (_, frames) = root_and_frames();
    let socket = frame_socket(&frames, &id);
    let panes = fetch_panes(&socket)?;
    let selector = non_empty_env("PANE").unwrap_or_default();
    let matches: Vec<&Value> = panes
        .iter()
        .filter(|pane| matches_selector(pane, &display_pane(pane), &selector))
        .collect();
    if matches.len() > 1 {
        return Err("Multiple panes have that name. Supply PANE=<pane ID> from pane-list.".into());
    }
    let name = matches
        .first()
        .and_then(|p| p.get("name").and_then(Value::as_str))
        .unwrap_or(&selector);
    let value = ipc_request(&socket, &json!({ "op": "pane-stop", "name": name }))?;
    print_json(&value)
}

fn run_edit_nvim() -> Result<(), String> {
    if !io::stdin().is_terminal() || !io::stdout().is_terminal() {
        return Err("Run the shared edit target with FILE=<path> to open an editor pane".into());
    }
    let encoded = non_empty_env("EDIT_PATH").ok_or("Missing EDIT_PATH")?;
    let file = decode_base64url(&encoded)?;
    let status = Command::new("nvim")
        .args(["--", &file])
        .status()
        .map_err(|e| e.to_string())?;
    if !status.success() {
        process::exit(status.code().unwrap_or(1));
    }
    Ok(())
}

pub fn run_input(dest: Option<&str>) -> Result<(), String> {
    let id = resolve_frame_id(dest, "input")?;
    let mut content = String::new();
    io::stdin()
        .read_to_string(&mut content)
        .map_err(|e| e.to_string())?;
    if content.trim().is_empty() {
        return Err("Supply input on stdin".into());
    }
    let (_, frames) = root_and_frames();
    ipc_request(
        &frame_socket(&frames, &id),
        &json!({ "op": "input", "content": content }),
    )?;
    Ok(())
}

fn sanitize_label(name: &str) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in name.to_ascii_lowercase().chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch);
            prev_dash = false;
        } else if !prev_dash {
            out.push('-');
            prev_dash = true;
        }
    }
    let trimmed = out.chars().take(46).collect::<String>();
    let cleaned = trimmed.trim_matches('-');
    if cleaned.is_empty() {
        "file".into()
    } else {
        cleaned.into()
    }
}

fn resolve_edit_path(base: &Path, input: &str) -> Result<PathBuf, String> {
    let candidate = base.join(input);
    if let Ok(meta) = fs::metadata(&candidate) {
        if !meta.is_file() {
            return Err(format!("Expected a file: {}", candidate.display()));
        }
        return fs::canonicalize(&candidate).map_err(|e| e.to_string());
    }
    let parent = candidate
        .parent()
        .ok_or_else(|| format!("Invalid path: {}", candidate.display()))?;
    let file_name = candidate
        .file_name()
        .ok_or_else(|| format!("Invalid path: {}", candidate.display()))?;
    let real_parent = fs::canonicalize(parent).map_err(|e| e.to_string())?;
    Ok(real_parent.join(file_name))
}

pub(crate) fn tmux_server_name(frames: &Path) -> String {
    non_empty_env("PHILBY_TMUX_SOCKET")
        .unwrap_or_else(|| format!("philby-{}", short_hash(&frames.to_string_lossy(), 12)))
}

pub fn run_edit(nvim: bool) -> Result<(), String> {
    if nvim {
        return run_edit_nvim();
    }
    let id = resolve_frame_id(None, "edit")
        .map_err(|_| "Run edit from a frame or supply id=<frame>".to_string())?;
    let file_arg = non_empty_env("FILE").ok_or("Supply FILE=<path>")?;
    let (root, frames) = root_and_frames();
    let file_path = resolve_edit_path(&frames.join(&id), &file_arg)?;
    let file = file_path.to_string_lossy().into_owned();
    let name = file_path
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "file".into());
    let pane_name = format!("edit-{}-{}", sanitize_label(&name), short_hash(&file, 12));
    let target = format!("edit-file-{}", encode_base64url(file.as_bytes()));
    let op = json!({
        "op": "pane-start",
        "name": pane_name,
        "source": "shared",
        "target": target,
    });
    let pane = ipc_request(&frame_socket(&frames, &id), &op)?;
    let pane_id = pane
        .get("pane")
        .and_then(Value::as_str)
        .ok_or("Missing pane ID in response")?;
    show_editor_pane(&tmux_server_name(&frames), &root, pane_id, &name)?;
    let started = pane
        .get("started")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    print_json(&json!({ "name": name, "file": file, "pane": pane_id, "started": started }))
}
