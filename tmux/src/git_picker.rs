use crossterm::{
    cursor,
    event::{self, Event, KeyCode, KeyEvent, KeyEventKind, KeyModifiers},
    execute,
    terminal::{self, Clear, ClearType, EnterAlternateScreen, LeaveAlternateScreen},
};
use std::io::{self, IsTerminal, Write};
use unicode_width::{UnicodeWidthChar, UnicodeWidthStr};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RepoChoice {
    Frame,
    CodeTarget,
}

impl RepoChoice {
    pub fn toggle(self) -> Self {
        match self {
            Self::Frame => Self::CodeTarget,
            Self::CodeTarget => Self::Frame,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Action {
    Continue,
    Cancel,
    Confirm(RepoChoice),
}

struct RawGuard;

impl RawGuard {
    fn enter() -> Result<Self, String> {
        terminal::enable_raw_mode().map_err(|e| e.to_string())?;
        let mut stdout = io::stdout();
        execute!(stdout, EnterAlternateScreen, cursor::Hide).map_err(|e| e.to_string())?;
        Ok(Self)
    }
}

impl Drop for RawGuard {
    fn drop(&mut self) {
        let mut stdout = io::stdout();
        let _ = execute!(stdout, cursor::Show, LeaveAlternateScreen);
        let _ = terminal::disable_raw_mode();
    }
}

pub fn clip_left(text: &str, max_width: usize) -> String {
    if text.width() <= max_width {
        return text.to_string();
    }
    if max_width <= 1 {
        return "…".repeat(max_width);
    }
    let budget = max_width - 1;
    let mut used = 0;
    let mut kept = Vec::new();
    for ch in text.chars().rev() {
        let w = ch.width().unwrap_or(0);
        if used + w > budget {
            break;
        }
        used += w;
        kept.push(ch);
    }
    kept.reverse();
    format!("…{}", kept.into_iter().collect::<String>())
}

fn highlight(label: &str, active: bool) -> String {
    if active {
        format!("\x1b[1;7m{label}\x1b[0m")
    } else {
        label.to_string()
    }
}

pub fn picker_lines(
    frame_id: &str,
    target_path: &str,
    choice: RepoChoice,
    width: usize,
) -> Vec<String> {
    let target_budget = width.saturating_sub(17).max(8);
    let frame_btn = format!(
        "[Frame: {}]",
        clip_left(frame_id, width.saturating_sub(10).max(4))
    );
    let target_btn = format!("[Code target: {}]", clip_left(target_path, target_budget));
    vec![
        "Open Git repository".into(),
        String::new(),
        highlight(&frame_btn, choice == RepoChoice::Frame),
        highlight(&target_btn, choice == RepoChoice::CodeTarget),
        String::new(),
        "↑/↓ select   Enter open   Esc cancel".into(),
    ]
}

fn strip_ansi_width(s: &str) -> usize {
    let mut plain = String::with_capacity(s.len());
    let mut chars = s.chars();
    while let Some(ch) = chars.next() {
        if ch == '\x1b' {
            for next in chars.by_ref() {
                if next == 'm' {
                    break;
                }
            }
        } else {
            plain.push(ch);
        }
    }
    plain.width()
}

fn render(frame_id: &str, target_path: &str, choice: RepoChoice) -> Result<(), String> {
    let (cols, rows) = terminal::size().map_err(|e| e.to_string())?;
    let width = usize::from(cols);
    let height = usize::from(rows);
    let lines = picker_lines(frame_id, target_path, choice, width);
    let top_pad = height.saturating_sub(lines.len()) / 2;
    let mut stdout = io::stdout();
    execute!(stdout, Clear(ClearType::All), cursor::MoveTo(0, 0)).map_err(|e| e.to_string())?;
    for (idx, line) in lines.iter().enumerate() {
        let row = top_pad + idx;
        if row >= height {
            break;
        }
        let col = width.saturating_sub(strip_ansi_width(line)) / 2;
        execute!(stdout, cursor::MoveTo(col as u16, row as u16)).map_err(|e| e.to_string())?;
        write!(stdout, "{line}").map_err(|e| e.to_string())?;
    }
    stdout.flush().map_err(|e| e.to_string())
}

fn apply_key(key: KeyEvent, choice: &mut RepoChoice) -> Action {
    if key.kind == KeyEventKind::Release {
        return Action::Continue;
    }
    if key.modifiers.contains(KeyModifiers::CONTROL) && matches!(key.code, KeyCode::Char('c' | 'd'))
    {
        return Action::Cancel;
    }
    match key.code {
        KeyCode::Esc | KeyCode::Char('q' | 'Q') => Action::Cancel,
        KeyCode::Enter => Action::Confirm(*choice),
        KeyCode::Up | KeyCode::Char('k' | 'K') => {
            *choice = RepoChoice::Frame;
            Action::Continue
        }
        KeyCode::Down | KeyCode::Char('j' | 'J') => {
            *choice = RepoChoice::CodeTarget;
            Action::Continue
        }
        KeyCode::Tab | KeyCode::BackTab => {
            *choice = choice.toggle();
            Action::Continue
        }
        _ => Action::Continue,
    }
}

pub fn pick_repository(frame_id: &str, target_path: &str) -> Result<Option<RepoChoice>, String> {
    if !io::stdin().is_terminal() || !io::stdout().is_terminal() {
        return Err("Repository selection requires a terminal".into());
    }
    let _guard = RawGuard::enter()?;
    let mut choice = RepoChoice::Frame;
    loop {
        render(frame_id, target_path, choice)?;
        if let Event::Key(key) = event::read().map_err(|e| e.to_string())? {
            match apply_key(key, &mut choice) {
                Action::Continue => {}
                Action::Cancel => return Ok(None),
                Action::Confirm(selected) => return Ok(Some(selected)),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key(code: KeyCode) -> KeyEvent {
        KeyEvent::new(code, KeyModifiers::NONE)
    }

    #[test]
    fn navigates_between_frame_and_code_target_and_confirms() {
        let mut choice = RepoChoice::Frame;
        assert_eq!(apply_key(key(KeyCode::Down), &mut choice), Action::Continue);
        assert_eq!(choice, RepoChoice::CodeTarget);
        assert_eq!(
            apply_key(key(KeyCode::Enter), &mut choice),
            Action::Confirm(RepoChoice::CodeTarget)
        );
        assert_eq!(apply_key(key(KeyCode::Up), &mut choice), Action::Continue);
        assert_eq!(choice, RepoChoice::Frame);
        assert_eq!(apply_key(key(KeyCode::Tab), &mut choice), Action::Continue);
        assert_eq!(choice, RepoChoice::CodeTarget);
        assert_eq!(apply_key(key(KeyCode::Esc), &mut choice), Action::Cancel);
    }

    #[test]
    fn highlights_selected_row_and_clips_long_paths_from_left() {
        assert_eq!(clip_left("/Users/system/wip/philby", 12), "…/wip/philby");
        let lines = picker_lines(
            "philby",
            "/Users/system/wip/philby",
            RepoChoice::CodeTarget,
            80,
        );
        assert_eq!(lines[2], "[Frame: philby]");
        assert_eq!(
            lines[3],
            "\x1b[1;7m[Code target: /Users/system/wip/philby]\x1b[0m"
        );
    }
}
