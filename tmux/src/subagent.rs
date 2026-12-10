use serde_json::{json, Value};
use std::{
    env, fs,
    os::unix::{fs::PermissionsExt, process::CommandExt},
    path::{Path, PathBuf},
    process::Command,
};

use crate::{
    ipc_cli::{
        fetch_panes, ipc_request, non_empty_env, print_json, resolve_frame_id, root_and_frames,
        tmux_server_name, validate_frame_id,
    },
    tmux::{frame_socket, send_key, send_text},
};

const GUARD_PROMPT: &str = "You are a coding subagent in a Philby frame. Never use git or lg in any way (no git status, diff, add, commit, push, checkout, branch, worktree, or lg). Only the user uses git and commits.";
const BLOCK_SCRIPT: &str = "#!/bin/sh\necho 'subagent: git and lg are disabled' >&2\nexit 126\n";

fn read_prompt_input() -> Result<Option<String>, String> {
    if let Some(path) = non_empty_env("PROMPT_FILE") {
        let text = fs::read_to_string(&path).map_err(|e| e.to_string())?;
        return Ok(Some(text));
    }
    Ok(non_empty_env("PROMPT"))
}

fn subagent_dir(frame_dir: &Path, name: &str) -> PathBuf {
    frame_dir.join("panes").join(name)
}

fn write_optional(path: &Path, value: Option<String>) -> Result<(), String> {
    if let Some(text) = value {
        fs::write(path, text).map_err(|e| e.to_string())?;
    }
    Ok(())
}

pub fn run_subagent_start(dest: Option<&str>) -> Result<(), String> {
    let id = resolve_frame_id(dest, "subagent-start")?;
    let name =
        validate_frame_id(&non_empty_env("PANE").ok_or("Supply PANE=<name> for subagent-start")?)?;
    let (_, frames) = root_and_frames();
    let dir = subagent_dir(&frames.join(&id), &name);
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    write_optional(
        &dir.join("model"),
        non_empty_env("MODEL").or_else(|| non_empty_env("SUBAGENT_MODEL")),
    )?;
    write_optional(&dir.join("initial-prompt.txt"), read_prompt_input()?)?;
    let op = json!({
        "op": "pane-start",
        "name": name,
        "source": "shared",
        "target": format!("subagent-{name}"),
    });
    let pane = ipc_request(&frame_socket(&frames, &id), &op)?;
    let pane_id = pane.get("pane").and_then(Value::as_str).unwrap_or("");
    let started = pane
        .get("started")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let session = dir.join("session.jsonl").to_string_lossy().into_owned();
    print_json(&json!({ "name": name, "pane": pane_id, "started": started, "session": session }))
}

fn install_block_bin(dir: &Path) -> Result<PathBuf, String> {
    let bin_dir = dir.join(".bin");
    fs::create_dir_all(&bin_dir).map_err(|e| e.to_string())?;
    for tool in ["git", "lg"] {
        let path = bin_dir.join(tool);
        fs::write(&path, BLOCK_SCRIPT).map_err(|e| e.to_string())?;
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).map_err(|e| e.to_string())?;
    }
    Ok(bin_dir)
}

fn read_trimmed(path: &Path) -> Option<String> {
    fs::read_to_string(path)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn take_initial_prompt(dir: &Path) -> Option<String> {
    let path = dir.join("initial-prompt.txt");
    let text = read_trimmed(&path)?;
    let _ = fs::remove_file(&path);
    Some(text)
}

pub fn run_subagent_exec(name: &str) -> Result<(), String> {
    let valid = validate_frame_id(name)?;
    let cwd = env::current_dir().map_err(|e| e.to_string())?;
    let dir = subagent_dir(&cwd, &valid);
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let bin_dir = install_block_bin(&dir)?;
    let existing_path = env::var("PATH").unwrap_or_default();
    let guarded_path = format!("{}:{existing_path}", bin_dir.display());
    let session = dir.join("session.jsonl");
    let mut cmd = Command::new("pi");
    cmd.env("PATH", guarded_path);
    cmd.args(["--session", &session.to_string_lossy()]);
    if let Some(model) =
        read_trimmed(&dir.join("model")).or_else(|| non_empty_env("SUBAGENT_MODEL"))
    {
        cmd.args(["--model", &model]);
    }
    cmd.args(["--append-system-prompt", GUARD_PROMPT]);
    if let Some(prompt) = take_initial_prompt(&dir) {
        cmd.arg(prompt);
    }
    let err = cmd.exec();
    Err(format!("Failed to exec pi: {err}"))
}

fn find_pane_id(panes: &[Value], selector: &str) -> Result<String, String> {
    let found = panes.iter().find(|pane| {
        pane.get("name").and_then(Value::as_str) == Some(selector)
            || pane.get("pane").and_then(Value::as_str) == Some(selector)
    });
    found
        .and_then(|p| p.get("pane").and_then(Value::as_str))
        .map(str::to_string)
        .ok_or_else(|| format!("Subagent pane not found: {selector}"))
}

pub fn run_subagent_send(dest: Option<&str>) -> Result<(), String> {
    let id = resolve_frame_id(dest, "subagent-send")?;
    let selector = non_empty_env("PANE").ok_or("Supply PANE=<name> for subagent-send")?;
    let (root, frames) = root_and_frames();
    let panes = fetch_panes(&frame_socket(&frames, &id))?;
    let pane_id = find_pane_id(&panes, &selector)?;
    let server = tmux_server_name(&frames);
    if let Some(key) = non_empty_env("KEY") {
        send_key(&server, &root, &pane_id, &key)?;
        return print_json(&json!({ "name": selector, "pane": pane_id, "key": key }));
    }
    let text = read_prompt_input()?.ok_or("Supply PROMPT, PROMPT_FILE, or KEY")?;
    send_text(&server, &root, &pane_id, &text)?;
    print_json(&json!({ "name": selector, "pane": pane_id, "sent": true }))
}
