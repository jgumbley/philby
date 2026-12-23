use rusqlite::Connection;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    env, fs,
    os::unix::fs::DirBuilderExt,
    path::{Path, PathBuf},
    process::{Command, Output},
    thread,
    time::{Duration, Instant},
};

use crate::pane_run::resume_editor;

pub fn short_hash(value: &str, length: usize) -> String {
    let digest = Sha256::digest(value.as_bytes());
    let hex: String = digest.iter().map(|b| format!("{b:02x}")).collect();
    hex[..length].to_string()
}

pub fn current_uid() -> u32 {
    unsafe { libc::getuid() }
}

pub fn frame_socket(frames_root: &Path, id: &str) -> PathBuf {
    let frames_str = frames_root.to_string_lossy();
    let runtime_dir = env::temp_dir().join(format!(
        "philby-{}-{}",
        current_uid(),
        short_hash(&frames_str, 16)
    ));
    runtime_dir.join(format!("{}.sock", short_hash(id, 16)))
}

#[derive(Serialize)]
pub struct FramePane {
    pub name: String,
    pub window: String,
    pub pane: String,
    pub target: String,
    pub source: String,
    pub log: Option<String>,
}

#[derive(Serialize)]
pub struct ServiceView {
    pub name: String,
    pub pane: String,
    pub pid: u32,
    pub dead: bool,
}

pub fn tmux(
    server: &str,
    root: &Path,
    args: &[&str],
    allow_failure: bool,
) -> Result<Output, String> {
    let conf = root.join("tmux").join("philby.conf");
    let output = Command::new("tmux")
        .args(["-L", server, "-f"])
        .arg(&conf)
        .args(args)
        .output()
        .map_err(|error| error.to_string())?;
    if !allow_failure && !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            format!("tmux exited {}", output.status)
        } else {
            stderr
        });
    }
    Ok(output)
}

pub fn pane_list(server: &str, root: &Path, format: &str) -> Result<String, String> {
    let output = tmux(server, root, &["list-panes", "-a", "-F", format], true)?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let missing_server = stderr.starts_with("no server running on ")
            || (stderr.starts_with("error connecting to ")
                && stderr.contains("(No such file or directory)"));
        if !missing_server {
            return Err(stderr.into_owned());
        }
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

pub fn owner_window(server: &str, root: &Path, id: &str) -> Result<Option<String>, String> {
    let format = "#{session_name}\t#{window_id}\t#{pane_id}\t#{@philby_frame}\t#{@philby_agent}\t#{@philby_pane}";
    let stdout = pane_list(server, root, format)?;
    let mut found = Vec::new();
    for line in stdout.lines() {
        let cols: Vec<&str> = line.split('\t').collect();
        if cols.len() >= 6
            && cols[0] == "philby"
            && cols[5].is_empty()
            && cols[3] == id
            && cols[4] == cols[2]
        {
            found.push(cols[1].to_string());
        }
    }
    if found.len() > 1 {
        return Err(format!("Multiple agent windows for {id}"));
    }
    Ok(found.into_iter().next())
}

pub fn list_frame_panes(server: &str, root: &Path, id: &str) -> Result<Vec<FramePane>, String> {
    let format = "#{session_name}\t#{@philby_frame}\t#{window_id}\t#{pane_id}\t#{@philby_view}\t#{@philby_pane}\t#{@philby_target}\t#{@philby_source}\t#{@philby_log}";
    let stdout = pane_list(server, root, format)?;
    let mut panes = Vec::new();
    for line in stdout.lines() {
        let cols: Vec<&str> = line.split('\t').collect();
        if cols.len() >= 9
            && cols[0] == "philby"
            && cols[1] == id
            && cols[3] == cols[4]
            && !cols[5].is_empty()
        {
            panes.push(FramePane {
                name: cols[5].to_string(),
                window: cols[2].to_string(),
                pane: cols[3].to_string(),
                target: cols[6].to_string(),
                source: cols[7].to_string(),
                log: if cols[8].is_empty() {
                    None
                } else {
                    Some(cols[8].to_string())
                },
            });
        }
    }
    Ok(panes)
}

pub fn service_window(name: &str) -> Option<(&'static str, &'static str)> {
    match name {
        "chrome" => Some(("@browser-chrome", "@philby_browser")),
        "firefox" => Some(("@browser-firefox", "@philby_browser")),
        _ => None,
    }
}

pub fn service_views(server: &str, root: &Path) -> Result<Vec<ServiceView>, String> {
    let format = "#{session_name}\t#{pane_id}\t#{pane_pid}\t#{pane_dead}\t#{@philby_browser}";
    let stdout = pane_list(server, root, format)?;
    let mut views = Vec::new();
    for line in stdout.lines() {
        let cols: Vec<&str> = line.split('\t').collect();
        if cols.len() >= 5 && cols[0] == "philby" && service_window(cols[4]).is_some() {
            let pid = cols[2].parse::<u32>().map_err(|e| e.to_string())?;
            views.push(ServiceView {
                name: cols[4].to_string(),
                pane: cols[1].to_string(),
                pid,
                dead: cols[3] == "1",
            });
        }
    }
    Ok(views)
}

pub fn open_shell(server: &str, root: &Path) -> Result<(), String> {
    let cwd = root.to_string_lossy();
    tmux(
        server,
        root,
        &["new-window", "-t", "philby:", "-c", &cwd],
        false,
    )?;
    crate::activity::arrange(server, "")
}

pub fn focus_pane(server: &str, root: &Path, pane: &str) -> Result<(), String> {
    tmux(
        server,
        root,
        &["select-window", "-t", pane, ";", "select-pane", "-t", pane],
        false,
    )?;
    Ok(())
}

pub fn show_editor_pane(server: &str, root: &Path, pane: &str, label: &str) -> Result<(), String> {
    let resume = resume_editor(pane);
    let mut args = vec![
        "rename-window",
        "-t",
        pane,
        "--",
        label,
        ";",
        "select-pane",
        "-t",
        pane,
        "-T",
        label,
        ";",
        "select-window",
        "-t",
        pane,
        ";",
        "select-pane",
        "-t",
        pane,
        ";",
    ];
    let resume_refs: Vec<&str> = resume.iter().map(String::as_str).collect();
    args.extend(resume_refs);
    tmux(server, root, &args, false)?;
    Ok(())
}

pub fn remove_pane(server: &str, root: &Path, pane: &str) -> Result<(), String> {
    let output = tmux(server, root, &["kill-pane", "-t", pane], true)?;
    if !output.status.success() {
        let existing = pane_list(server, root, "#{pane_id}")?;
        if existing.lines().any(|line| line == pane) {
            return Err(String::from_utf8_lossy(&output.stderr).into_owned());
        }
    }
    Ok(())
}

pub struct ProcessPane<'a> {
    pub pane: &'a str,
    pub source: &'a str,
    pub target: &'a str,
    pub log: &'a str,
}

pub fn close_process_pane(
    server: &str,
    root: &Path,
    proc_pane: &ProcessPane<'_>,
) -> Result<(), String> {
    let ProcessPane {
        pane,
        source,
        target,
        log,
    } = *proc_pane;
    if source == "shared" && target == "listen-record" {
        let state = || -> Result<Option<String>, String> {
            let prefix = format!("{pane} ");
            Ok(pane_list(server, root, "#{pane_id} #{pane_dead}")?
                .lines()
                .find(|row| row.starts_with(&prefix))
                .map(str::to_string))
        };
        let alive = format!("{pane} 0");
        if state()?.as_deref() == Some(alive.as_str()) {
            let sent = tmux(server, root, &["send-keys", "-t", pane, "Enter"], true)?;
            if !sent.status.success() && state()?.is_some() {
                return Err(String::from_utf8_lossy(&sent.stderr).into_owned());
            }
            let deadline = Instant::now() + Duration::from_secs(10);
            while state()?.as_deref() == Some(alive.as_str()) {
                if Instant::now() >= deadline {
                    remove_pane(server, root, pane)?;
                    return Err(
                        "Recorder timed out finalizing; the last phrase may be incomplete".into(),
                    );
                }
                thread::sleep(Duration::from_millis(50));
            }
            if state()?.is_some() {
                return Err(format!(
                    "Recorder failed to finalize; inspect its pane log: {log}"
                ));
            }
            return Ok(());
        }
    }
    remove_pane(server, root, pane)
}

pub fn send_text(server: &str, root: &Path, pane: &str, text: &str) -> Result<(), String> {
    tmux(server, root, &["send-keys", "-t", pane, "-l", text], false)?;
    tmux(server, root, &["send-keys", "-t", pane, "Enter"], false)?;
    Ok(())
}

pub fn send_key(server: &str, root: &Path, pane: &str, key: &str) -> Result<(), String> {
    tmux(server, root, &["send-keys", "-t", pane, key], false)?;
    Ok(())
}

pub fn stop_server(server: &str, root: &Path, launch_dir: &Path) -> Result<(), String> {
    let _ = fs::remove_dir_all(launch_dir);
    let _ = tmux(server, root, &["kill-session", "-t", "philby"], true)?;
    let _ = tmux(server, root, &["kill-server"], true)?;
    Ok(())
}

pub fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

pub fn ensure_private_dir(dir: &Path) -> Result<(), String> {
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(dir)
        .map_err(|e| e.to_string())
}

pub fn opening_lock(runtime_dir: &Path) -> Result<Connection, String> {
    ensure_private_dir(runtime_dir)?;
    let conn = Connection::open(runtime_dir.join("open.sqlite")).map_err(|e| e.to_string())?;
    conn.execute_batch("PRAGMA busy_timeout=15000; BEGIN EXCLUSIVE")
        .map_err(|e| e.to_string())?;
    Ok(conn)
}

pub struct WindowSpec<'a> {
    pub name: &'a str,
    pub cwd: &'a Path,
    pub format: &'a str,
    pub command: &'a [&'a str],
}

pub fn create_window(server: &str, root: &Path, spec: &WindowSpec<'_>) -> Result<String, String> {
    let has_session = tmux(server, root, &["has-session", "-t", "philby"], true)?
        .status
        .success();
    let cwd_str = spec.cwd.to_string_lossy();
    let mut args = if has_session {
        vec!["new-window", "-t", "philby:"]
    } else {
        vec!["new-session", "-s", "philby"]
    };
    args.extend([
        "-d",
        "-P",
        "-F",
        spec.format,
        "-n",
        spec.name,
        "-c",
        &cwd_str,
    ]);
    args.extend(spec.command);
    let output = tmux(server, root, &args, false)?;
    if has_session {
        crate::activity::arrange(server, "")?;
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

pub fn install_controls(
    server: &str,
    root: &Path,
    frames_root: &Path,
    new_window_cmd: &str,
) -> Result<(), String> {
    let panes_bin = root.join("target").join("release").join("panes");
    let close_parts = [
        "env".to_string(),
        format!("PHILBY_ROOT={}", root.display()),
        format!("PHILBY_FRAMES_DIR={}", frames_root.display()),
        format!("PHILBY_TMUX_SOCKET={server}"),
        panes_bin.to_string_lossy().into_owned(),
        "close-view".to_string(),
    ];
    let close_cmd = close_parts
        .iter()
        .map(|s| shell_quote(s))
        .collect::<Vec<_>>()
        .join(" ");
    let close_conf = root.join("tmux").join("close.conf");
    let close_conf_str = close_conf.to_string_lossy();
    tmux(
        server,
        root,
        &[
            "set-option",
            "-g",
            "@philby_new_window",
            new_window_cmd,
            ";",
            "set-option",
            "-g",
            "@philby_close_view",
            &close_cmd,
            ";",
            "source-file",
            &close_conf_str,
        ],
        false,
    )?;
    Ok(())
}
