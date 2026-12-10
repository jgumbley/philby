use crossterm::{
    cursor,
    event::{self, Event, KeyCode, KeyEvent, KeyEventKind, KeyModifiers},
    execute,
    terminal::{self, Clear, ClearType},
};
use std::{
    env, fs,
    io::{self, BufRead, BufReader, IsTerminal, Write},
    os::unix::net::UnixStream,
    path::{Path, PathBuf},
    process::Command,
    time::{Duration, UNIX_EPOCH},
};

use crate::tmux::frame_socket;

#[derive(Clone)]
pub struct FrameEntry {
    pub id: String,
    pub running: bool,
    pub last_used: f64,
}

struct RawGuard;

impl RawGuard {
    fn enter() -> Result<Self, String> {
        terminal::enable_raw_mode().map_err(|e| e.to_string())?;
        Ok(Self)
    }
}

impl Drop for RawGuard {
    fn drop(&mut self) {
        let _ = terminal::disable_raw_mode();
        let mut stdout = io::stdout();
        let _ = execute!(stdout, cursor::Show);
    }
}

fn validate_frame_id(value: &str) -> Result<(), String> {
    let valid = !value.is_empty()
        && value.len() <= 64
        && value.as_bytes()[0]
            .is_ascii_lowercase()
            .then_some(())
            .is_some()
        || (!value.is_empty() && value.len() <= 64 && value.as_bytes()[0].is_ascii_digit());
    let all_ok = value
        .bytes()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-');
    if !valid || !all_ok {
        return Err(
            "Frame ID must be 1–64 lowercase letters, digits or hyphens, beginning with a letter or digit"
                .into(),
        );
    }
    Ok(())
}

fn sorted_frames(frames: &[FrameEntry], by_last_used: bool) -> Vec<FrameEntry> {
    let mut ordered = frames.to_vec();
    if by_last_used {
        ordered.sort_by(|a, b| {
            b.last_used
                .total_cmp(&a.last_used)
                .then_with(|| a.id.cmp(&b.id))
        });
    } else {
        ordered.sort_by(|a, b| a.id.cmp(&b.id));
    }
    ordered
}

fn render_frames(
    ordered: &[FrameEntry],
    selected: usize,
    by_last_used: bool,
    info: &str,
) -> Result<(), String> {
    let mut stdout = io::stdout();
    execute!(
        stdout,
        Clear(ClearType::All),
        cursor::MoveTo(0, 0),
        cursor::Hide
    )
    .map_err(|e| e.to_string())?;
    write!(stdout, "\x1b[36;1mOpen a frame\x1b[0m\r\n\r\n").map_err(|e| e.to_string())?;
    let total = ordered.len() + 1;
    let visible = 8usize.min(total);
    let start = selected.saturating_sub(visible - 1);
    for idx in start..(start + visible).min(total) {
        let marker = if idx == selected {
            "\x1b[36m› "
        } else {
            "  "
        };
        let reset = if idx == selected { "\x1b[0m" } else { "" };
        if idx == 0 {
            write!(stdout, "{marker}New frame…{reset}\r\n").map_err(|e| e.to_string())?;
        } else {
            let f = &ordered[idx - 1];
            let desc = if f.running {
                "Open — switch to frame"
            } else {
                "Closed — resume conversation"
            };
            write!(stdout, "{marker}{}  \x1b[2m{desc}\x1b[0m{reset}\r\n", f.id)
                .map_err(|e| e.to_string())?;
        }
    }
    let sort_label = if by_last_used { "last used" } else { "name" };
    let footer = if info.is_empty() {
        format!("↑/↓ select · Enter opens · Esc cancels · Tab sort ({sort_label})")
    } else {
        info.to_string()
    };
    write!(stdout, "\r\n\x1b[2m{footer}\x1b[0m").map_err(|e| e.to_string())?;
    stdout.flush().map_err(|e| e.to_string())
}

fn render_input(value: &str, info: &str) -> Result<(), String> {
    let mut stdout = io::stdout();
    execute!(
        stdout,
        Clear(ClearType::All),
        cursor::MoveTo(0, 0),
        cursor::Show
    )
    .map_err(|e| e.to_string())?;
    write!(stdout, "\x1b[36;1mChoose a frame ID\x1b[0m\r\n\r\n").map_err(|e| e.to_string())?;
    write!(stdout, "Frame ID: {value}").map_err(|e| e.to_string())?;
    let footer = if info.is_empty() { "Enter opens" } else { info };
    write!(stdout, "\r\n\r\n\x1b[2m{footer}\x1b[0m").map_err(|e| e.to_string())?;
    execute!(stdout, cursor::MoveTo((10 + value.len()) as u16, 2)).map_err(|e| e.to_string())?;
    stdout.flush().map_err(|e| e.to_string())
}

fn frame_running(socket_path: &Path) -> bool {
    let Ok(mut stream) = UnixStream::connect(socket_path) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(200)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(200)));
    if stream.write_all(b"{\"op\":\"status\"}\n").is_err() {
        return false;
    }
    let mut line = String::new();
    let mut reader = BufReader::new(stream);
    reader.read_line(&mut line).map(|n| n > 0).unwrap_or(false)
}

fn last_used_ms(state_dir: &Path) -> f64 {
    ["last-used", "durable.sqlite", "durable.sqlite-wal"]
        .iter()
        .filter_map(|file| fs::metadata(state_dir.join(file)).ok())
        .filter_map(|meta| meta.modified().ok())
        .filter_map(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|dur| dur.as_secs_f64() * 1000.0)
        .fold(0.0, f64::max)
}

fn discover_frames(frames_root: &Path) -> Vec<FrameEntry> {
    let Ok(entries) = fs::read_dir(frames_root) else {
        return Vec::new();
    };
    let mut frames = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name();
        let id = name.to_string_lossy();
        if validate_frame_id(&id).is_err() {
            continue;
        }
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let socket = frame_socket(frames_root, &id);
        frames.push(FrameEntry {
            id: id.into_owned(),
            running: frame_running(&socket),
            last_used: last_used_ms(&path.join(".state")),
        });
    }
    frames.sort_by(|a, b| a.id.cmp(&b.id));
    frames
}

pub fn pick_frame() -> Result<(), String> {
    let root = PathBuf::from(env::var("PHILBY_ROOT").map_err(|_| "PHILBY_ROOT is required")?);
    let frames_root = env::var("PHILBY_FRAMES_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| root.join("frames"));
    let frames = discover_frames(&frames_root);
    let Some(chosen) = run_picker(&frames)? else {
        return Ok(());
    };
    let node = env::var("PHILBY_NODE").unwrap_or_else(|_| "node".into());
    let cli = root.join("dist").join("src").join("cli.js");
    let status = Command::new(node)
        .arg("--disable-warning=ExperimentalWarning")
        .arg(cli)
        .args(["open", &chosen])
        .status()
        .map_err(|e| e.to_string())?;
    if !status.success() {
        return Err(format!("Failed to open frame {chosen}"));
    }
    Ok(())
}

fn run_picker(frames: &[FrameEntry]) -> Result<Option<String>, String> {
    if !io::stdin().is_terminal() {
        return Err("Frame selection requires a terminal".into());
    }
    let _guard = RawGuard::enter()?;

    let mut by_last_used = true;
    let mut step_id = frames.is_empty();
    let mut selected: usize = 0;
    let mut input = String::new();
    let mut info = String::new();

    loop {
        let ordered = sorted_frames(frames, by_last_used);
        if step_id {
            render_input(&input, &info)?;
        } else {
            render_frames(&ordered, selected, by_last_used, &info)?;
        }
        let Event::Key(KeyEvent {
            code,
            modifiers,
            kind,
            ..
        }) = event::read().map_err(|e| e.to_string())?
        else {
            continue;
        };
        if kind == KeyEventKind::Release {
            continue;
        }
        if matches!(code, KeyCode::Char('c' | 'd')) && modifiers.contains(KeyModifiers::CONTROL) {
            return Ok(None);
        }
        if step_id {
            match code {
                KeyCode::Esc => {
                    if frames.is_empty() {
                        return Ok(None);
                    }
                    step_id = false;
                    info.clear();
                }
                KeyCode::Backspace => {
                    input.pop();
                    info.clear();
                }
                KeyCode::Char('u') if modifiers.contains(KeyModifiers::CONTROL) => {
                    input.clear();
                    info.clear();
                }
                KeyCode::Enter => match validate_frame_id(&input) {
                    Ok(()) => return Ok(Some(input)),
                    Err(err) => info = err,
                },
                KeyCode::Char(c) if !modifiers.contains(KeyModifiers::CONTROL) => {
                    input.push(c);
                    info.clear();
                }
                _ => {}
            }
        } else {
            let total = ordered.len() + 1;
            match code {
                KeyCode::Esc => return Ok(None),
                KeyCode::Up => selected = selected.saturating_sub(1),
                KeyCode::Down => selected = (selected + 1).min(total - 1),
                KeyCode::Tab => {
                    by_last_used = !by_last_used;
                    selected = 0;
                }
                KeyCode::Enter => {
                    if selected == 0 {
                        input.clear();
                        info.clear();
                        step_id = true;
                    } else {
                        return Ok(Some(ordered[selected - 1].id.clone()));
                    }
                }
                _ => {}
            }
        }
    }
}
