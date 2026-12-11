use std::{
    env, fs,
    io::Read,
    os::unix::fs::FileTypeExt,
    path::Path,
    process::{Child, Command, Stdio},
    thread,
    time::{Duration, Instant},
};

#[derive(Clone, Debug, PartialEq)]
struct Pane {
    socket: String,
    pane: String,
    tty: String,
}

fn tmux(socket: &str, args: &[&str]) -> Result<String, String> {
    let mut child = Command::new("tmux")
        .args(["-S", socket])
        .args(args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| e.to_string())?;
    let stdout = capture(child.stdout.take().ok_or("Missing tmux stdout")?);
    let stderr = capture(child.stderr.take().ok_or("Missing tmux stderr")?);
    finish_tmux(&mut child, stdout, stderr)
}

fn capture(mut stream: impl Read + Send + 'static) -> thread::JoinHandle<Result<String, String>> {
    thread::spawn(move || {
        let mut output = String::new();
        stream
            .read_to_string(&mut output)
            .map_err(|e| e.to_string())?;
        Ok(output.trim().to_string())
    })
}

fn finish_tmux(
    child: &mut Child,
    stdout: thread::JoinHandle<Result<String, String>>,
    stderr: thread::JoinHandle<Result<String, String>>,
) -> Result<String, String> {
    let status = wait_tmux(child)?;
    let stdout = captured(stdout)?;
    let stderr = captured(stderr)?;
    if !status.success() {
        return Err(stderr);
    }
    Ok(stdout)
}

fn captured(reader: thread::JoinHandle<Result<String, String>>) -> Result<String, String> {
    reader.join().map_err(|_| "tmux output reader failed")?
}

fn wait_tmux(child: &mut Child) -> Result<std::process::ExitStatus, String> {
    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        if let Some(status) = child.try_wait().map_err(|e| e.to_string())? {
            return Ok(status);
        }
        if Instant::now() >= deadline {
            return timeout(child);
        }
        thread::sleep(Duration::from_millis(5));
    }
}

fn timeout(child: &mut Child) -> Result<std::process::ExitStatus, String> {
    child.kill().map_err(|e| e.to_string())?;
    child.wait().map_err(|e| e.to_string())?;
    Err("tmux timed out".into())
}

fn stale(error: &str) -> bool {
    error.starts_with("no server running on ")
        || (error.starts_with("error connecting to ")
            && (error.ends_with("(No such file or directory)")
                || error.ends_with("(Connection refused)")))
}

fn list_panes(socket: &str, launching: &str) -> Result<Vec<Pane>, String> {
    pane_rows(socket, launching)?
        .lines()
        .map(|row| parse_pane(socket, row))
        .collect()
}

fn pane_rows(socket: &str, launching: &str) -> Result<String, String> {
    match tmux(
        socket,
        &["list-panes", "-a", "-F", "#{pane_id}\t#{pane_tty}"],
    ) {
        Ok(rows) => Ok(rows),
        Err(error) => stale_rows(socket, launching, error),
    }
}

fn stale_rows(socket: &str, launching: &str, error: String) -> Result<String, String> {
    if socket != launching && stale(&error) {
        Ok(String::new())
    } else {
        Err(error)
    }
}

fn parse_pane(socket: &str, row: &str) -> Result<Pane, String> {
    let (pane, tty) = row.split_once('\t').ok_or("Invalid tmux pane listing")?;
    Ok(Pane {
        socket: socket.into(),
        pane: pane.into(),
        tty: tty.into(),
    })
}

fn discover(socket: &str) -> Result<Vec<Pane>, String> {
    let directory = Path::new(socket)
        .parent()
        .ok_or("Invalid tmux socket path")?;
    let mut panes = Vec::new();
    for entry in fs::read_dir(directory).map_err(|e| e.to_string())? {
        panes.extend(entry_panes(entry, socket)?);
    }
    Ok(panes)
}

fn entry_panes(entry: std::io::Result<fs::DirEntry>, socket: &str) -> Result<Vec<Pane>, String> {
    let entry = entry.map_err(|e| e.to_string())?;
    if entry.file_type().map_err(|e| e.to_string())?.is_socket() {
        return list_panes(&entry.path().to_string_lossy(), socket);
    }
    Ok(Vec::new())
}

fn parent<'a>(current: &Pane, panes: &'a [Pane]) -> Result<Option<&'a Pane>, String> {
    if tmux(
        &current.socket,
        &[
            "display-message",
            "-p",
            "-t",
            &current.pane,
            "#{window_linked}",
        ],
    )? == "1"
    {
        return Err(
            "Kitty navigation cannot configure a tmux window linked to multiple sessions".into(),
        );
    }
    let client = attached_client(current)?;
    let parents: Vec<_> = panes.iter().filter(|item| item.tty == client).collect();
    if parents.len() > 1 {
        return Err("Cannot identify a unique enclosing tmux pane for Kitty navigation".into());
    }
    Ok(parents.first().copied())
}

fn attached_client(current: &Pane) -> Result<String, String> {
    let session = tmux(
        &current.socket,
        &[
            "display-message",
            "-p",
            "-t",
            &current.pane,
            "#{session_id}",
        ],
    )?;
    let clients = tmux(
        &current.socket,
        &["list-clients", "-t", &session, "-F", "#{client_tty}"],
    )?;
    let clients: Vec<_> = clients.lines().collect();
    if clients.len() != 1 {
        return Err(
            "Kitty navigation requires exactly one attached client per enclosing tmux session"
                .into(),
        );
    }
    Ok(clients[0].to_string())
}

fn route() -> Result<Vec<Pane>, String> {
    let socket = env::var("TMUX").unwrap_or_default();
    if socket.is_empty() {
        return Ok(Vec::new());
    }
    let socket = socket.split(',').next().unwrap_or_default();
    let pane = env::var("TMUX_PANE").map_err(|_| "TMUX_PANE is required for Kitty navigation")?;
    let panes = discover(socket)?;
    let current = panes
        .iter()
        .find(|item| item.socket == socket && item.pane == pane)
        .ok_or("Cannot find the launching tmux pane for Kitty navigation")?;
    enclosing_route(current, &panes)
}

fn enclosing_route<'a>(current: &'a Pane, panes: &'a [Pane]) -> Result<Vec<Pane>, String> {
    let mut current = Some(current);
    let mut route = Vec::new();
    while let Some(item) = current {
        if route.contains(item) {
            return Err("Circular tmux attachment route".into());
        }
        route.push(item.clone());
        current = parent(item, panes)?;
    }
    Ok(route)
}

fn enable(route: &[Pane], changed: &mut Vec<(Pane, String)>) -> Result<(), String> {
    for pane in route {
        let previous = tmux(
            &pane.socket,
            &[
                "show-options",
                "-p",
                "-v",
                "-t",
                &pane.pane,
                "allow-passthrough",
            ],
        )?;
        tmux(
            &pane.socket,
            &[
                "set-option",
                "-p",
                "-t",
                &pane.pane,
                "allow-passthrough",
                "on",
            ],
        )?;
        changed.push((pane.clone(), previous));
    }
    Ok(())
}

fn restore(pane: &Pane, previous: &str) -> Result<(), String> {
    let args = if previous.is_empty() {
        vec!["set-option", "-pu", "-t", &pane.pane, "allow-passthrough"]
    } else {
        vec![
            "set-option",
            "-p",
            "-t",
            &pane.pane,
            "allow-passthrough",
            previous,
        ]
    };
    tmux(&pane.socket, &args).map(|_| ())
}

pub fn with_passthrough<T>(run: impl FnOnce(usize) -> Result<T, String>) -> Result<T, String> {
    let route = route()?;
    let mut changed = Vec::new();
    let result = enable(&route, &mut changed).and_then(|()| run(route.len()));
    let errors: Vec<_> = changed
        .iter()
        .rev()
        .filter_map(|(pane, previous)| restore(pane, previous).err())
        .collect();
    if errors.is_empty() {
        return result;
    }
    let failure = result.err().unwrap_or_default();
    Err(format!(
        "Failed to restore tmux passthrough after Kitty navigation setup\n{failure}\n{}",
        errors.join("\n")
    ))
}

pub fn run_command(args: &[&str]) -> Result<(), String> {
    with_passthrough(|depth| {
        let (program, args) = args.split_first().ok_or("Missing passthrough command")?;
        let status = Command::new(program)
            .args(args)
            .env("PHILBY_TMUX_DEPTH", depth.to_string())
            .status()
            .map_err(|e| e.to_string())?;
        if !status.success() {
            return Err(format!("Kitty passthrough command failed: {status}"));
        }
        Ok(())
    })
}
