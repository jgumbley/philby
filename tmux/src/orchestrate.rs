use serde::{Deserialize, Serialize};
use std::{
    env,
    fs::{self, OpenOptions},
    io::{BufRead, BufReader, IsTerminal, Write},
    os::unix::{
        fs::{MetadataExt, OpenOptionsExt, PermissionsExt},
        net::UnixStream,
    },
    path::Path,
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use crate::{
    kitty,
    tmux::{
        close_process_pane, create_window, ensure_private_dir, frame_socket, install_controls,
        list_frame_panes, opening_lock, owner_window, shell_quote, short_hash, tmux, ProcessPane,
        WindowSpec,
    },
};

#[derive(Deserialize)]
pub struct StartPaneRequest {
    pub server: String,
    pub root: String,
    pub frames_root: String,
    pub id: String,
    pub name: String,
    pub target: String,
    pub source: String,
    pub logging: Option<bool>,
    pub env_file: String,
}

#[derive(Serialize)]
pub struct StartPaneResult {
    pub name: String,
    pub pane: String,
    pub log: Option<String>,
    pub started: bool,
}

#[derive(Deserialize)]
pub struct OpenFrameRequest {
    pub server: String,
    pub root: String,
    pub frames_root: String,
    pub runtime_dir: String,
    pub id: String,
    pub serve_cmd: String,
    pub new_window_cmd: String,
}

#[derive(Deserialize)]
pub struct OpenSelectorRequest {
    pub server: String,
    pub root: String,
    pub frames_root: String,
    pub runtime_dir: String,
    pub pi_agent_dir: String,
    pub node_path: String,
    pub new_window_cmd: String,
}

fn is_lower_alnum(b: u8) -> bool {
    b.is_ascii_lowercase() || b.is_ascii_digit()
}

fn is_valid_slug(value: &str) -> bool {
    let bytes = value.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 64
        && is_lower_alnum(bytes[0])
        && bytes.iter().all(|&b| is_lower_alnum(b) || b == b'-')
}

pub fn validate_frame_id(value: &str) -> Result<(), String> {
    if !is_valid_slug(value) {
        return Err(
            "Frame ID must be 1–64 lowercase letters, digits or hyphens, beginning with a letter or digit"
                .into(),
        );
    }
    Ok(())
}

fn validate_pane_name(name: &str) -> Result<(), String> {
    if !is_valid_slug(name) {
        return Err(
            "Pane name must be 1–64 lowercase letters, digits or hyphens, beginning with a letter or digit"
                .into(),
        );
    }
    Ok(())
}

fn validate_target(target: &str) -> Result<(), String> {
    let bytes = target.as_bytes();
    let valid = !bytes.is_empty()
        && bytes[0].is_ascii_alphanumeric()
        && bytes
            .iter()
            .all(|&b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'));
    if !valid {
        return Err("Supply a named Make target".into());
    }
    Ok(())
}

fn validate_pane_recipe(name: &str, target: &str, source: &str) -> Result<(), String> {
    validate_pane_name(name)?;
    validate_target(target)?;
    if source != "frame" && source != "shared" {
        return Err("Pane source must be frame or shared".into());
    }
    Ok(())
}

fn prepare_pane_log(log_path: &Path) -> Result<(), String> {
    let pane_dir = log_path
        .parent()
        .ok_or_else(|| format!("Invalid pane log path: {}", log_path.display()))?;
    let panes_dir = pane_dir
        .parent()
        .ok_or_else(|| format!("Invalid pane directory: {}", pane_dir.display()))?;
    for dir in [panes_dir, pane_dir] {
        ensure_private_dir(dir)?;
        let meta = fs::symlink_metadata(dir).map_err(|e| e.to_string())?;
        if !meta.is_dir() {
            return Err(format!(
                "Pane directory must be a directory: {}",
                dir.display()
            ));
        }
    }
    let file = OpenOptions::new()
        .append(true)
        .create(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(log_path)
        .map_err(|e| e.to_string())?;
    let meta = file.metadata().map_err(|e| e.to_string())?;
    if !meta.is_file() || meta.nlink() != 1 {
        return Err(format!(
            "Pane log must be a regular file with a single link: {}",
            log_path.display()
        ));
    }
    file.set_permissions(fs::Permissions::from_mode(0o600))
        .map_err(|e| e.to_string())?;
    Ok(())
}

fn tmux_with_timeout(
    server: &str,
    root: &Path,
    args: &[&str],
    timeout: Duration,
) -> Result<(), String> {
    let conf = root.join("tmux").join("philby.conf");
    let mut child = Command::new("tmux")
        .args(["-L", server, "-f"])
        .arg(&conf)
        .args(args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| e.to_string())?;
    let deadline = Instant::now() + timeout;
    loop {
        if let Some(status) = child.try_wait().map_err(|e| e.to_string())? {
            if status.success() {
                return Ok(());
            }
            let out = child.wait_with_output().map_err(|e| e.to_string())?;
            let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
            return Err(if stderr.is_empty() {
                format!("tmux exited {status}")
            } else {
                stderr
            });
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Err("tmux command timed out".into());
        }
        thread::sleep(Duration::from_millis(20));
    }
}

fn unique_channel(name: &str) -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let seed = format!("{name}:{}:{nanos}", std::process::id());
    format!("philby-pane-{}", short_hash(&seed, 16))
}

fn pane_option_args<'a>(
    req: &'a StartPaneRequest,
    pane: &'a str,
    log_val: &'a str,
) -> Vec<&'a str> {
    vec![
        "set-option",
        "-w",
        "-t",
        pane,
        "@philby_frame",
        &req.id,
        ";",
        "set-option",
        "-w",
        "-t",
        pane,
        "@philby_pane",
        &req.name,
        ";",
        "set-option",
        "-w",
        "-t",
        pane,
        "@philby_target",
        &req.target,
        ";",
        "set-option",
        "-w",
        "-t",
        pane,
        "@philby_source",
        &req.source,
        ";",
        "set-option",
        "-w",
        "-t",
        pane,
        "@philby_view",
        pane,
        ";",
        "set-option",
        "-p",
        "-t",
        pane,
        "@philby_log",
        log_val,
        ";",
        "select-pane",
        "-t",
        pane,
        "-T",
        &req.name,
        ";",
    ]
}

fn output_pipe(req: &StartPaneRequest, logging: bool) -> Result<String, String> {
    let mut pipe = String::new();
    if logging {
        pipe.push_str(&format!(
            "tee -a #{{q:pane_start_path}}/panes/{}/out.log | ",
            req.name
        ));
    }
    let filter = Path::new(&req.frames_root)
        .join(&req.id)
        .join("scripts/pane-activity")
        .join(&req.name);
    if req.source == "frame" && filter.try_exists().map_err(|e| e.to_string())? {
        let meta = fs::metadata(&filter).map_err(|e| e.to_string())?;
        if !meta.is_file() || meta.mode() & 0o111 == 0 {
            return Err(format!("Expected executable filter: {}", filter.display()));
        }
        pipe.push_str(&format!(
            "env -i PATH=\"$PATH\" #{{q:pane_start_path}}/scripts/pane-activity/{} | ",
            req.name
        ));
    }
    let bin = shell_quote(&req.root).replace('#', "##");
    let server = shell_quote(&req.server).replace('#', "##");
    Ok(format!(
        "{pipe}{bin}/target/release/panes watch-output {server} #{{pane_id}}"
    ))
}

fn configure_and_wait_pane(
    req: &StartPaneRequest,
    pane: &str,
    log: Option<&str>,
    channel: &str,
) -> Result<(), String> {
    let root = Path::new(&req.root);
    let ready = format!("{channel}-ready");
    let pipe_cmd = output_pipe(req, log.is_some())?;
    let mut args = pane_option_args(req, pane, log.unwrap_or(""));
    args.extend(["pipe-pane", "-O", "-t", pane, &pipe_cmd, ";"]);
    args.extend(["wait-for", "-S", channel, ";", "wait-for", &ready]);
    tmux_with_timeout(&req.server, root, &args, Duration::from_secs(3))?;
    let err_out = tmux(
        &req.server,
        root,
        &["show-options", "-pqv", "-t", pane, "@philby_launch_error"],
        false,
    )?;
    let launch_err = String::from_utf8_lossy(&err_out.stdout).trim().to_string();
    if !launch_err.is_empty() {
        return Err(launch_err);
    }
    Ok(())
}

fn check_existing_pane(
    existing: &crate::tmux::FramePane,
    req: &StartPaneRequest,
) -> Result<StartPaneResult, String> {
    if existing.target != req.target || existing.source != req.source {
        return Err(format!(
            "Pane {} already uses a different Make target",
            req.name
        ));
    }
    if let Some(logging) = req.logging {
        if logging != existing.log.is_some() {
            return Err(format!(
                "Pane {} already uses a different logging setting",
                req.name
            ));
        }
    }
    Ok(StartPaneResult {
        name: req.name.clone(),
        pane: existing.pane.clone(),
        log: existing.log.clone(),
        started: false,
    })
}

fn spawn_pane_window(
    req: &StartPaneRequest,
    anchor: &str,
    tools: &Path,
    channel: &str,
) -> Result<String, String> {
    let root = Path::new(&req.root);
    let panes_bin = root.join("target").join("release").join("panes");
    let launch_cmd = [
        panes_bin.to_string_lossy().into_owned(),
        "pane-run".into(),
        req.env_file.clone(),
        req.id.clone(),
        req.name.clone(),
        req.target.clone(),
        req.source.clone(),
        channel.to_string(),
    ]
    .iter()
    .map(|s| shell_quote(s))
    .collect::<Vec<_>>()
    .join(" ");
    let tools_str = tools.to_string_lossy();
    let pane_out = tmux(
        &req.server,
        root,
        &[
            "new-window",
            "-adP",
            "-F",
            "#{pane_id}",
            "-t",
            anchor,
            "-n",
            &req.name,
            "-c",
            &tools_str,
            &launch_cmd,
        ],
        false,
    )?;
    Ok(String::from_utf8_lossy(&pane_out.stdout).trim().to_string())
}

pub fn start_pane(req: &StartPaneRequest) -> Result<StartPaneResult, String> {
    validate_frame_id(&req.id)?;
    validate_pane_recipe(&req.name, &req.target, &req.source)?;
    let root = Path::new(&req.root);
    let owner = owner_window(&req.server, root, &req.id)?
        .ok_or_else(|| format!("Frame {} has no agent window", req.id))?;
    let views = list_frame_panes(&req.server, root, &req.id)?;
    if let Some(existing) = views.iter().find(|v| v.name == req.name) {
        return check_existing_pane(existing, req);
    }
    let tools = Path::new(&req.frames_root).join(&req.id);
    let log = if req.logging == Some(false) {
        None
    } else {
        let log_path = tools.join("panes").join(&req.name).join("out.log");
        prepare_pane_log(&log_path)?;
        Some(log_path.to_string_lossy().into_owned())
    };
    let anchor = views
        .last()
        .map(|v| v.window.as_str())
        .unwrap_or(owner.as_str());
    let channel = unique_channel(&req.name);
    let pane = spawn_pane_window(req, anchor, &tools, &channel)?;
    if let Err(err) = configure_and_wait_pane(req, &pane, log.as_deref(), &channel) {
        let _ = tmux(&req.server, root, &["kill-window", "-t", &pane], true);
        let suffix = log
            .as_deref()
            .map(|l| format!(". See {l}"))
            .unwrap_or_default();
        return Err(format!("Could not start pane {}: {err}{suffix}", req.name));
    }
    Ok(StartPaneResult {
        name: req.name.clone(),
        pane,
        log,
        started: true,
    })
}

pub fn stop_pane(server: &str, root: &Path, id: &str, name: &str) -> Result<(), String> {
    validate_pane_name(name)?;
    let views = list_frame_panes(server, root, id)?;
    let view = views
        .into_iter()
        .find(|v| v.name == name)
        .ok_or_else(|| format!("Frame {id} has no pane named {name}"))?;
    let proc_pane = ProcessPane {
        pane: &view.pane,
        source: &view.source,
        target: &view.target,
        log: view.log.as_deref().unwrap_or(""),
    };
    close_process_pane(server, root, &proc_pane)
}

pub fn close_frame_panes(server: &str, root: &Path, id: &str) -> Result<(), String> {
    let mut first_error = None;
    for view in list_frame_panes(server, root, id)? {
        let proc_pane = ProcessPane {
            pane: &view.pane,
            source: &view.source,
            target: &view.target,
            log: view.log.as_deref().unwrap_or(""),
        };
        if let Err(err) = close_process_pane(server, root, &proc_pane) {
            if first_error.is_none() {
                first_error = Some(err);
            }
        }
    }
    match first_error {
        Some(err) => Err(err),
        None => Ok(()),
    }
}

fn frame_running(frames_root: &Path, id: &str) -> bool {
    let sock = frame_socket(frames_root, id);
    let Ok(mut stream) = UnixStream::connect(&sock) else {
        return false;
    };
    let timeout = Some(Duration::from_secs(2));
    let _ = stream.set_read_timeout(timeout);
    let _ = stream.set_write_timeout(timeout);
    if stream.write_all(b"{\"op\":\"status\"}\n").is_err() {
        return false;
    }
    let mut line = String::new();
    BufReader::new(stream)
        .read_line(&mut line)
        .ok()
        .filter(|&n| n > 0)
        .and_then(|_| serde_json::from_str::<serde_json::Value>(line.trim()).ok())
        .map(|v| v.get("error").is_none() && v.get("value").is_some())
        .unwrap_or(false)
}

fn mark_used(frames_root: &Path, id: &str) -> Result<(), String> {
    let path = frames_root.join(id).join(".state").join("last-used");
    OpenOptions::new()
        .create(true)
        .truncate(true)
        .write(true)
        .mode(0o600)
        .open(path)
        .map_err(|e| e.to_string())?;
    Ok(())
}

fn outer_tmux_option(pane: &str, command: &str, flags: &str, value: Option<&str>) -> String {
    let mut args = vec![command, flags, "-t", pane, "automatic-rename-format"];
    if let Some(val) = value {
        args.push(val);
    }
    Command::new("tmux")
        .args(&args)
        .output()
        .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
        .unwrap_or_default()
}

fn restore_outer_window(pane: &str, previous: &str) {
    if previous.is_empty() {
        outer_tmux_option(pane, "set-option", "-wu", None);
    } else {
        outer_tmux_option(
            pane,
            "set-option",
            "-w",
            Some(previous.trim_end_matches('\n')),
        );
    }
}

fn attach_session(server: &str, root: &Path, id: &str) -> Result<(), String> {
    if !std::io::stdin().is_terminal() || env::var("PHILBY_DETACHED").as_deref() == Ok("1") {
        println!("{id}");
        return Ok(());
    }
    let socket_out = tmux(
        server,
        root,
        &["display-message", "-p", "#{socket_path}"],
        false,
    )?;
    let socket_path = String::from_utf8_lossy(&socket_out.stdout)
        .trim()
        .to_string();
    if env::var("TMUX")
        .ok()
        .and_then(|t| t.split(',').next().map(str::to_string))
        .as_deref()
        == Some(socket_path.as_str())
    {
        return Ok(());
    }
    if cfg!(target_os = "macos") && env::var("KITTY_WINDOW_ID").is_ok() {
        if !std::io::stdout().is_terminal() {
            return Err("Kitty navigation requires terminal output; stdout is redirected".into());
        }
        kitty::install()?;
    }
    let outer_pane = env::var("TMUX")
        .ok()
        .and_then(|_| env::var("TMUX_PANE").ok());
    let previous = outer_pane.as_deref().map(|pane| {
        let prev = outer_tmux_option(pane, "show-options", "-wqv", None);
        outer_tmux_option(pane, "set-option", "-w", Some("philby"));
        prev
    });
    let status = Command::new("tmux")
        .args(["-L", server, "attach-session", "-t", "philby"])
        .status()
        .map_err(|e| e.to_string());
    if let (Some(pane), Some(prev)) = (outer_pane.as_deref(), previous.as_deref()) {
        restore_outer_window(pane, prev);
    }
    let code = status?;
    if !code.success() {
        return Err(format!("tmux exited {code}"));
    }
    Ok(())
}

fn identify_owner(server: &str, root: &Path, target: &str, id: &str) -> Result<(), String> {
    tmux(
        server,
        root,
        &["select-pane", "-t", target, "-T", id],
        false,
    )?;
    let pane_out = tmux(
        server,
        root,
        &["display-message", "-p", "-t", target, "#{pane_id}"],
        false,
    )?;
    let pane = String::from_utf8_lossy(&pane_out.stdout).trim().to_string();
    tmux(
        server,
        root,
        &[
            "set-option",
            "-w",
            "-t",
            target,
            "@philby_frame",
            id,
            ";",
            "set-option",
            "-w",
            "-t",
            target,
            "@philby_agent",
            &pane,
        ],
        false,
    )?;
    Ok(())
}

fn start_frame_window(req: &OpenFrameRequest, existing: Option<&str>) -> Result<String, String> {
    let root = Path::new(&req.root);
    let frames_root = Path::new(&req.frames_root);
    close_frame_panes(&req.server, root, &req.id)?;
    if let Some(win) = existing {
        let _ = tmux(&req.server, root, &["kill-window", "-t", win], true)?;
    }
    let cmd = [req.serve_cmd.as_str()];
    let spec = WindowSpec {
        name: &req.id,
        cwd: root,
        format: "#{window_id}",
        command: &cmd,
    };
    let target = create_window(&req.server, root, &spec)?;
    identify_owner(&req.server, root, &target, &req.id)?;
    for _ in 0..200 {
        if frame_running(frames_root, &req.id) {
            return Ok(target);
        }
        thread::sleep(Duration::from_millis(100));
    }
    let capture = tmux(
        &req.server,
        root,
        &["capture-pane", "-p", "-t", &target],
        true,
    )?;
    Err(format!(
        "Frame {} failed to start. {}",
        req.id,
        String::from_utf8_lossy(&capture.stdout)
    ))
}

pub fn open_frame(req: &OpenFrameRequest) -> Result<(), String> {
    let root = Path::new(&req.root);
    let frames_root = Path::new(&req.frames_root);
    {
        let _lock = opening_lock(Path::new(&req.runtime_dir))?;
        let current = frame_running(frames_root, &req.id);
        let existing = owner_window(&req.server, root, &req.id)?;
        let target = if current {
            existing.ok_or_else(|| format!("{} is running without a tmux view", req.id))?
        } else {
            start_frame_window(req, existing.as_deref())?
        };
        install_controls(&req.server, root, frames_root, &req.new_window_cmd)?;
        tmux(&req.server, root, &["select-window", "-t", &target], false)?;
        let agent_out = tmux(
            &req.server,
            root,
            &["show-options", "-wqv", "-t", &target, "@philby_agent"],
            false,
        )?;
        let agent = String::from_utf8_lossy(&agent_out.stdout)
            .trim()
            .to_string();
        tmux(&req.server, root, &["select-pane", "-t", &agent], false)?;
        mark_used(frames_root, &req.id)?;
    }
    attach_session(&req.server, root, &req.id)
}

fn selector_command(req: &OpenSelectorRequest) -> String {
    let panes_bin = Path::new(&req.root)
        .join("target")
        .join("release")
        .join("panes");
    [
        "env".to_string(),
        format!("PHILBY_ROOT={}", req.root),
        format!("PHILBY_FRAMES_DIR={}", req.frames_root),
        format!("PHILBY_TMUX_SOCKET={}", req.server),
        format!("PI_CODING_AGENT_DIR={}", req.pi_agent_dir),
        format!("PHILBY_NODE={}", req.node_path),
        panes_bin.to_string_lossy().into_owned(),
        "pick-frame".to_string(),
    ]
    .iter()
    .map(|s| shell_quote(s))
    .collect::<Vec<_>>()
    .join(" ")
}

pub fn open_selector(req: &OpenSelectorRequest) -> Result<(), String> {
    let root = Path::new(&req.root);
    let frames_root = Path::new(&req.frames_root);
    {
        let _lock = opening_lock(Path::new(&req.runtime_dir))?;
        let out = tmux(
            &req.server,
            root,
            &[
                "list-windows",
                "-t",
                "philby",
                "-F",
                "#{window_id}\t#{window_name}",
            ],
            true,
        )?;
        let existing = String::from_utf8_lossy(&out.stdout)
            .lines()
            .find_map(|line| {
                let mut parts = line.split('\t');
                let id = parts.next()?;
                (parts.next() == Some("+")).then(|| id.to_string())
            });
        let target = match existing {
            Some(id) => id,
            None => {
                let cmd = selector_command(req);
                let cmd_refs = [cmd.as_str()];
                let spec = WindowSpec {
                    name: "+",
                    cwd: root,
                    format: "#{window_id}",
                    command: &cmd_refs,
                };
                create_window(&req.server, root, &spec)?
            }
        };
        install_controls(&req.server, root, frames_root, &req.new_window_cmd)?;
        tmux(&req.server, root, &["select-window", "-t", &target], false)?;
    }
    if std::io::stdin().is_terminal() {
        attach_session(&req.server, root, "+")?;
    }
    Ok(())
}
