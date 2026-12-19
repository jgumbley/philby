use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    io::{BufRead, BufReader, Write},
    os::unix::net::UnixStream,
    path::{Path, PathBuf},
    time::Duration,
};

use crate::tmux::{
    create_window, focus_pane, install_controls, opening_lock, pane_list, service_views,
    service_window, short_hash, tmux, ServiceView, WindowSpec,
};

pub struct ServiceCtx<'a> {
    pub server: &'a str,
    pub root: &'a Path,
    pub runtime_dir: &'a Path,
}

pub struct ServiceTarget<'a> {
    pub name: &'a str,
    pub pane: &'a str,
    pub pid: u32,
}

#[derive(Deserialize)]
pub struct OpenServiceRequest {
    pub server: String,
    pub root: String,
    pub frames_root: String,
    pub runtime_dir: String,
    pub name: String,
    pub cwd: String,
    pub command: Vec<String>,
    pub focus: bool,
    pub new_window_cmd: String,
}

#[derive(Serialize)]
pub struct OpenServiceResult {
    pub pane: String,
    pub started: bool,
}

fn service_socket(runtime_dir: &Path, server: &str, name: &str) -> PathBuf {
    let key = format!("{server}:{name}");
    runtime_dir.join(format!("@b{}.sock", short_hash(&key, 16)))
}

fn kill_service(view: &ServiceView) -> Result<(), String> {
    if view.dead {
        return Ok(());
    }
    let rc = unsafe { libc::kill(view.pid as libc::pid_t, libc::SIGKILL) };
    if rc != 0 {
        let err = std::io::Error::last_os_error();
        if err.raw_os_error() != Some(libc::ESRCH) {
            return Err(err.to_string());
        }
    }
    Ok(())
}

fn create_service_window(
    req: &OpenServiceRequest,
    title: &str,
    marker: &str,
    cmd_refs: &[&str],
) -> Result<String, String> {
    let root = Path::new(&req.root);
    let output = tmux(
        &req.server,
        root,
        &["list-windows", "-t", "philby", "-F", "#{window_name}"],
        true,
    )?;
    let windows = String::from_utf8_lossy(&output.stdout);
    if windows.trim().split('\n').any(|w| w == title) {
        return Err(format!("Window {title} is not an owned service"));
    }
    let spec = WindowSpec {
        name: title,
        cwd: Path::new(&req.cwd),
        format: "#{pane_id}",
        command: cmd_refs,
    };
    let pane = create_window(&req.server, root, &spec)?;
    tmux(
        &req.server,
        root,
        &["set-option", "-p", "-t", &pane, marker, &req.name],
        false,
    )?;
    Ok(pane)
}

fn respawn_service_pane(
    req: &OpenServiceRequest,
    pane: &str,
    cmd_refs: &[&str],
) -> Result<(), String> {
    let mut args = vec!["respawn-pane", "-t", pane, "-c", &req.cwd];
    args.extend(cmd_refs);
    tmux(&req.server, Path::new(&req.root), &args, false)?;
    Ok(())
}

fn configure_service_pane(req: &OpenServiceRequest, pane: &str, title: &str) -> Result<(), String> {
    let root = Path::new(&req.root);
    tmux(
        &req.server,
        root,
        &[
            "set-option",
            "-w",
            "-t",
            pane,
            "@philby_pane",
            &req.name,
            ";",
            "select-pane",
            "-t",
            pane,
            "-T",
            title,
        ],
        false,
    )?;
    install_controls(
        &req.server,
        root,
        Path::new(&req.frames_root),
        &req.new_window_cmd,
    )?;
    if req.focus {
        focus_pane(&req.server, root, pane)?;
    }
    Ok(())
}

pub fn open_service(req: &OpenServiceRequest) -> Result<OpenServiceResult, String> {
    let (title, marker) =
        service_window(&req.name).ok_or_else(|| format!("Unknown service {}", req.name))?;
    if req.command.len() < 2 {
        return Err("Service requires a command and arguments".into());
    }
    let _lock = opening_lock(Path::new(&req.runtime_dir))?;
    let root = Path::new(&req.root);
    let views: Vec<ServiceView> = service_views(&req.server, root)?
        .into_iter()
        .filter(|v| v.name == req.name)
        .collect();
    if views.len() > 1 {
        return Err(format!("Multiple service panes for {}", req.name));
    }
    let cmd_refs: Vec<&str> = req.command.iter().map(String::as_str).collect();
    let (pane, started) = match views.first() {
        Some(view) => {
            if view.dead {
                respawn_service_pane(req, &view.pane, &cmd_refs)?;
            }
            (view.pane.clone(), view.dead)
        }
        None => (create_service_window(req, title, marker, &cmd_refs)?, true),
    };
    configure_service_pane(req, &pane, title)?;
    Ok(OpenServiceResult { pane, started })
}

pub fn close_service_pane(ctx: &ServiceCtx<'_>, target: &ServiceTarget<'_>) -> Result<(), String> {
    let _lock = opening_lock(ctx.runtime_dir)?;
    let views = service_views(ctx.server, ctx.root)?;
    let Some(view) = views
        .into_iter()
        .find(|v| v.name == target.name && v.pane == target.pane)
    else {
        let panes = pane_list(ctx.server, ctx.root, "#{pane_id}")?;
        if !panes.trim().split('\n').any(|p| p == target.pane) {
            return Ok(());
        }
        return Err(format!(
            "Pane {} is not an owned {} service",
            target.pane, target.name
        ));
    };
    if view.pid != target.pid {
        return Err(format!(
            "Pane {} is not the expected {} service process",
            target.pane, target.name
        ));
    }
    kill_service(&view)?;
    let result = tmux(
        ctx.server,
        ctx.root,
        &["kill-pane", "-t", target.pane],
        true,
    )?;
    if !result.status.success()
        && service_views(ctx.server, ctx.root)?
            .iter()
            .any(|v| v.pane == target.pane)
    {
        return Err(String::from_utf8_lossy(&result.stderr).into_owned());
    }
    Ok(())
}

pub fn terminate_service(ctx: &ServiceCtx<'_>, target: &ServiceTarget<'_>) -> Result<(), String> {
    let _lock = opening_lock(ctx.runtime_dir)?;
    let views = service_views(ctx.server, ctx.root)?;
    let Some(view) = views
        .into_iter()
        .find(|v| v.name == target.name && v.pane == target.pane && v.pid == target.pid)
    else {
        return Err(format!(
            "Pane {} is not the expected {} service process",
            target.pane, target.name
        ));
    };
    kill_service(&view)
}

fn disconnect_service_socket(socket_path: &Path, name: &str) -> Result<(), String> {
    let mut stream = UnixStream::connect(socket_path).map_err(|e| e.to_string())?;
    let timeout = Some(Duration::from_secs(5));
    stream
        .set_read_timeout(timeout)
        .map_err(|e| e.to_string())?;
    stream
        .set_write_timeout(timeout)
        .map_err(|e| e.to_string())?;
    stream
        .write_all(b"{\"op\":\"disconnect\"}\n")
        .map_err(|e| e.to_string())?;
    let mut line = String::new();
    let n = BufReader::new(stream).read_line(&mut line).map_err(|e| {
        if e.kind() == std::io::ErrorKind::WouldBlock || e.kind() == std::io::ErrorKind::TimedOut {
            format!("Timed out disconnecting {name} service")
        } else {
            e.to_string()
        }
    })?;
    if n == 0 {
        return Err(format!(
            "{name} service closed before disconnect acknowledgement"
        ));
    }
    parse_disconnect_response(&line, name)
}

fn parse_disconnect_response(line: &str, name: &str) -> Result<(), String> {
    let val: Value = serde_json::from_str(line.trim()).map_err(|e| e.to_string())?;
    if let Some(err) = val.get("error").and_then(Value::as_str) {
        return Err(err.to_string());
    }
    let disconnected = val
        .get("value")
        .and_then(|v| v.get("disconnected"))
        .and_then(Value::as_bool);
    if disconnected != Some(true) {
        return Err(format!("Invalid disconnect response from {name} service"));
    }
    Ok(())
}

fn fallback_terminate(ctx: &ServiceCtx<'_>, view: &ServiceView, first_error: String) -> String {
    let mut errors = vec![first_error];
    let still_alive = service_views(ctx.server, ctx.root)
        .map(|views| {
            views
                .iter()
                .any(|c| c.name == view.name && c.pane == view.pane && c.pid == view.pid && !c.dead)
        })
        .unwrap_or(false);
    if still_alive {
        let target = ServiceTarget {
            name: &view.name,
            pane: &view.pane,
            pid: view.pid,
        };
        if let Err(err) = terminate_service(ctx, &target) {
            errors.push(err);
        }
    }
    format!(
        "Failed to disconnect {}; unfinished work may have been interrupted. Inspect the application before retrying.\n{}",
        view.name,
        errors.join("\n")
    )
}

pub fn close_services(ctx: &ServiceCtx<'_>) -> Result<(), String> {
    let mut failures = Vec::new();
    for view in service_views(ctx.server, ctx.root)?
        .into_iter()
        .filter(|v| !v.dead)
    {
        let sock = service_socket(ctx.runtime_dir, ctx.server, &view.name);
        if let Err(err) = disconnect_service_socket(&sock, &view.name) {
            failures.push(fallback_terminate(ctx, &view, err));
        }
    }
    if !failures.is_empty() {
        return Err(failures.join("\n"));
    }
    Ok(())
}
