use std::{
    env,
    io::{BufRead, BufReader, Write},
    os::unix::net::UnixStream,
    path::{Path, PathBuf},
    process::Command,
    time::Duration,
};

use crate::{
    confirm::confirm,
    tmux::{self, frame_socket, short_hash},
};

fn request_close(socket_path: &Path, pane: &str) -> Result<bool, String> {
    let Ok(mut stream) = UnixStream::connect(socket_path) else {
        return Ok(false);
    };
    let _ = stream.set_read_timeout(Some(Duration::from_secs(90)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(15)));
    let payload = serde_json::json!({ "op": "close", "pane": pane }).to_string();
    stream
        .write_all(format!("{payload}\n").as_bytes())
        .map_err(|e| e.to_string())?;
    let mut line = String::new();
    let mut reader = BufReader::new(stream);
    let n = reader.read_line(&mut line).map_err(|e| e.to_string())?;
    if n == 0 {
        return Err("Frame closed before acknowledgement".into());
    }
    let response: serde_json::Value =
        serde_json::from_str(line.trim()).map_err(|e| e.to_string())?;
    if let Some(err) = response.get("error").and_then(|v| v.as_str()) {
        return Err(err.to_string());
    }
    Ok(true)
}

pub fn close_view(pane: &str) -> Result<(), String> {
    let root = PathBuf::from(env::var("PHILBY_ROOT").map_err(|_| "PHILBY_ROOT is required")?);
    let frames_root = env::var("PHILBY_FRAMES_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| root.join("frames"));
    let server = env::var("PHILBY_TMUX_SOCKET")
        .unwrap_or_else(|_| format!("philby-{}", short_hash(&frames_root.to_string_lossy(), 12)));

    let format = "#{session_name}\t#{pane_id}\t#{@philby_browser}\t#{pane_pid}\t#{@philby_frame}\t#{@philby_agent}\t#{@philby_view}\t#{pane_dead}";
    let stdout = tmux::pane_list(&server, &root, format)?;
    let Some(row) = stdout.lines().find_map(|line| {
        let cols: Vec<&str> = line.split('\t').collect();
        (cols.len() >= 8 && cols[0] == "philby" && cols[1] == pane).then_some(cols)
    }) else {
        return Ok(());
    };

    let (browser, pid, id, agent, view, dead) = (row[2], row[3], row[4], row[5], row[6], row[7]);
    if browser == "chrome" || browser == "firefox" {
        if confirm(&format!("Kill pane {browser}?"))? {
            if dead != "1" && !pid.is_empty() {
                let _ = Command::new("kill").args(["-9", pid]).status();
            }
            tmux::remove_pane(&server, &root, pane)?;
        }
        return Ok(());
    }
    if pane != agent && pane != view {
        return Ok(());
    }

    let is_frame = pane == agent;
    let label = if is_frame {
        id.to_string()
    } else {
        let out = tmux::tmux(
            &server,
            &root,
            &["display-message", "-p", "-t", pane, "#{window_name}"],
            false,
        )?;
        String::from_utf8_lossy(&out.stdout).trim_end().to_string()
    };
    let title = if is_frame {
        format!("Kill frame {label} and its panes?")
    } else {
        format!("Kill pane {label}?")
    };
    if !confirm(&title)? {
        return Ok(());
    }

    if is_frame {
        if dead == "0" && request_close(&frame_socket(&frames_root, id), pane)? {
            tmux::remove_pane(&server, &root, pane)?;
            return Ok(());
        }
        for child in tmux::list_frame_panes(&server, &root, id)? {
            tmux::close_process_pane(
                &server,
                &root,
                &child.pane,
                &child.source,
                &child.target,
                child.log.as_deref().unwrap_or(""),
            )?;
        }
        tmux::remove_pane(&server, &root, pane)?;
    } else if let Some(child) = tmux::list_frame_panes(&server, &root, id)?
        .into_iter()
        .find(|p| p.pane == pane)
    {
        tmux::close_process_pane(
            &server,
            &root,
            &child.pane,
            &child.source,
            &child.target,
            child.log.as_deref().unwrap_or(""),
        )?;
    }
    Ok(())
}
