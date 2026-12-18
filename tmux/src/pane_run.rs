use std::{
    collections::HashMap,
    env, fs,
    io::{self, IsTerminal, Write},
    os::unix::process::{CommandExt, ExitStatusExt},
    path::Path,
    process::{Child, Command},
    time::Duration,
};

fn tmux(args: &[&str]) -> Result<(), String> {
    let output = Command::new("tmux")
        .args(args)
        .output()
        .map_err(|e| e.to_string())?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().to_string());
    }
    Ok(())
}

fn launch_environment(path: &str) -> Result<(), String> {
    let bytes = fs::read(path).map_err(|_| "Cannot read launch environment")?;
    let environment: HashMap<String, String> =
        serde_json::from_slice(&bytes).map_err(|_| "Invalid launch environment")?;
    apply_environment(environment);
    Ok(())
}

fn apply_environment(environment: HashMap<String, String>) {
    let terminal: Vec<_> = ["TERM", "TMUX", "TMUX_PANE"]
        .into_iter()
        .filter_map(|key| env::var(key).ok().map(|value| (key, value)))
        .collect();
    for (key, _) in env::vars_os() {
        env::remove_var(key);
    }
    for (key, value) in environment {
        env::set_var(key, value);
    }
    for (key, value) in terminal {
        env::set_var(key, value);
    }
}

pub struct Recipe<'a> {
    pub id: &'a str,
    pub name: &'a str,
    pub target: &'a str,
    pub source: &'a str,
}

pub fn launch(path: &str, recipe: Recipe<'_>, channel: &str) -> Result<(), String> {
    tmux(&["wait-for", channel])?;
    let mut started = false;
    let result = launch_environment(path).and_then(|()| run_pane(recipe, channel, &mut started));
    if !started {
        let message = result
            .as_ref()
            .err()
            .map(String::as_str)
            .unwrap_or("Pane did not start");
        launch_error(channel, message)?;
    }
    result
}

fn launch_error(channel: &str, message: &str) -> Result<(), String> {
    let pane = env::var("TMUX_PANE").map_err(|e| e.to_string())?;
    tmux(&[
        "set-option",
        "-p",
        "-t",
        &pane,
        "@philby_launch_error",
        message,
    ])?;
    tmux(&["wait-for", "-S", &format!("{channel}-ready")])
}

fn owning_pane(id: &str) -> Result<(String, String), String> {
    let pane =
        env::var("TMUX_PANE").map_err(|_| "Pane requires its owning frame and a tmux terminal")?;
    let root = env::var("PHILBY_ROOT")
        .map_err(|_| "Pane requires its owning frame and a tmux terminal")?;
    if !io::stdin().is_terminal() || env::var("PHILBY_FRAME").as_deref() != Ok(id) {
        return Err("Pane requires its owning frame and a tmux terminal".into());
    }
    Ok((pane, root))
}

fn make_command(root: &str, source: &str, target: &str) -> Command {
    let mut command = Command::new("make");
    command.arg("--no-print-directory");
    if source == "shared" {
        command.args(["-f", &format!("{root}/shared/panes/Makefile")]);
    }
    command.args(["--", target]);
    unsafe {
        command.pre_exec(|| {
            libc::signal(libc::SIGINT, libc::SIG_DFL);
            Ok(())
        });
    }
    command
}

fn run_pane(recipe: Recipe<'_>, channel: &str, started: &mut bool) -> Result<(), String> {
    let Recipe {
        id,
        name,
        target,
        source,
    } = recipe;
    let (pane, root) = owning_pane(id)?;
    let file = editor_document(source, target);
    let label = file
        .as_deref()
        .and_then(|f| Path::new(f).file_name())
        .map(|f| f.to_string_lossy().into_owned())
        .unwrap_or_else(|| format!("{name}: {target}"));
    let managed = Managed {
        command: make_command(&root, source, target),
        pane,
        label,
        editor: file.is_some(),
        close_on_exit: source == "shared"
            && (target == "listen-record"
                || target == "git-view"
                || target.starts_with("wiki-edit-")),
    };
    managed.run(channel, started)
}

struct Managed {
    command: Command,
    pane: String,
    label: String,
    editor: bool,
    close_on_exit: bool,
}

impl Managed {
    fn run(mut self, channel: &str, started: &mut bool) -> Result<(), String> {
        let _signal = Interrupt::ignore();
        loop {
            let status = self.execute(channel, started)?;
            if self.close_on_exit {
                return oneshot_result(&self.label, status);
            }
            self.prompt(status)?;
        }
    }

    fn execute(
        &mut self,
        channel: &str,
        started: &mut bool,
    ) -> Result<std::process::ExitStatus, String> {
        let mut child = self.command.spawn().map_err(|e| e.to_string())?;
        acknowledge(channel, started)?;
        child.wait().map_err(|e| e.to_string())
    }

    fn prompt(&self, status: std::process::ExitStatus) -> Result<(), String> {
        print!(
            "\n{} finished ({}). Press Enter to rerun. ",
            self.label,
            status_label(status)
        );
        io::stdout().flush().map_err(|e| e.to_string())?;
        wait_for_rerun(&self.pane, self.editor)
    }
}

fn acknowledge(channel: &str, started: &mut bool) -> Result<(), String> {
    if !*started {
        tmux(&["wait-for", "-S", &format!("{channel}-ready")])?;
        *started = true;
    }
    Ok(())
}

fn status_label(status: std::process::ExitStatus) -> String {
    match status.signal() {
        Some(signal) => format!("signal {}", signal_name(signal)),
        None => format!("exit code {}", status.code().unwrap_or(1)),
    }
}

fn signal_name(signal: i32) -> String {
    match signal {
        libc::SIGINT => "SIGINT".into(),
        libc::SIGTERM => "SIGTERM".into(),
        libc::SIGHUP => "SIGHUP".into(),
        _ => signal.to_string(),
    }
}

fn oneshot_result(label: &str, status: std::process::ExitStatus) -> Result<(), String> {
    if status.success() {
        Ok(())
    } else {
        Err(format!("{label} finished ({})", status_label(status)))
    }
}

fn read_enter() -> Result<(), String> {
    let mut line = String::new();
    if io::stdin()
        .read_line(&mut line)
        .map_err(|e| e.to_string())?
        == 0
    {
        return Err("Pane terminal input ended".into());
    }
    Ok(())
}

fn wait_for_rerun(pane: &str, editor: bool) -> Result<(), String> {
    if !editor {
        return read_enter();
    }
    tmux(&["set-option", "-p", "-t", pane, "@philby_editor_idle", "1"])?;
    let mut waiter = Command::new("tmux")
        .args(["wait-for", &format!("philby-editor-{pane}")])
        .spawn()
        .map_err(|e| e.to_string())?;
    let result = wait_editor(pane, &mut waiter);
    if result.is_err() {
        let _ = waiter.kill();
        let _ = waiter.wait();
    }
    result
}

fn wait_editor(pane: &str, waiter: &mut Child) -> Result<(), String> {
    loop {
        if let Some(status) = waiter.try_wait().map_err(|e| e.to_string())? {
            return editor_wait_result(status);
        }
        editor_input(pane)?;
    }
}

fn editor_wait_result(status: std::process::ExitStatus) -> Result<(), String> {
    if status.success() {
        Ok(())
    } else {
        Err("tmux editor wait failed".into())
    }
}

fn editor_input(pane: &str) -> Result<(), String> {
    if crate::terminal::readable(Duration::from_millis(30))? {
        read_enter()?;
        let args = resume_editor(pane);
        tmux(&args.iter().map(String::as_str).collect::<Vec<_>>())?;
    }
    Ok(())
}

struct Interrupt(libc::sighandler_t);

impl Interrupt {
    fn ignore() -> Self {
        Self(unsafe { libc::signal(libc::SIGINT, libc::SIG_IGN) })
    }
}

impl Drop for Interrupt {
    fn drop(&mut self) {
        unsafe {
            libc::signal(libc::SIGINT, self.0);
        }
    }
}

pub fn encode_base64url(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = u32::from(chunk[0]);
        let b1 = u32::from(*chunk.get(1).unwrap_or(&0));
        let b2 = u32::from(*chunk.get(2).unwrap_or(&0));
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((n >> 6) & 63) as usize] as char);
        }
        if chunk.len() > 2 {
            out.push(TABLE[(n & 63) as usize] as char);
        }
    }
    out
}

pub fn decode_base64url(input: &str) -> Result<String, String> {
    let mut bytes = Vec::with_capacity(input.len() * 3 / 4);
    let mut buf: u32 = 0;
    let mut bits: u8 = 0;
    for byte in input.bytes().take_while(|byte| *byte != b'=') {
        let val = base64_value(byte)?;
        buf = (buf << 6) | u32::from(val);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            bytes.push((buf >> bits) as u8);
            buf &= (1 << bits) - 1;
        }
    }
    String::from_utf8(bytes).map_err(|error| error.to_string())
}

fn base64_value(byte: u8) -> Result<u8, String> {
    const TABLE: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    TABLE
        .iter()
        .position(|value| *value == byte)
        .map(|index| index as u8)
        .ok_or_else(|| format!("Invalid base64url byte: {byte}"))
}

pub fn editor_document(source: &str, target: &str) -> Option<String> {
    if source != "shared" {
        return None;
    }
    target
        .strip_prefix("edit-file-")
        .or_else(|| target.strip_prefix("wiki-edit-"))
        .and_then(|encoded| decode_base64url(encoded).ok())
}

pub fn resume_editor(pane: &str) -> Vec<String> {
    vec![
        "if-shell".into(),
        "-F".into(),
        "-t".into(),
        pane.into(),
        "#{@philby_editor_idle}".into(),
        format!("set-option -pu -t {pane} @philby_editor_idle ; wait-for -S philby-editor-{pane}"),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrips_base64url() {
        let encoded = encode_base64url(b"hello.md");
        assert_eq!(encoded, "aGVsbG8ubWQ");
        assert_eq!(decode_base64url(&encoded).as_deref(), Ok("hello.md"));
    }

    #[test]
    fn decodes_editor_document_target() {
        assert_eq!(
            editor_document("shared", "edit-file-aGVsbG8ubWQ").as_deref(),
            Some("hello.md")
        );
        assert_eq!(
            editor_document("shared", "wiki-edit-aGVsbG8ubWQ").as_deref(),
            Some("hello.md")
        );
        assert_eq!(editor_document("frame", "edit-file-aGVsbG8ubWQ"), None);
        assert_eq!(editor_document("shared", "git-view"), None);
    }

    #[test]
    fn builds_resume_editor_command() {
        let args = resume_editor("%4");
        assert_eq!(args[0], "if-shell");
        assert_eq!(args[3], "%4");
        assert!(args[5].contains("philby-editor-%4"));
    }
}
