use crossterm::{
    cursor,
    event::{self, Event, KeyCode, KeyEvent, KeyEventKind, KeyModifiers},
    execute,
    terminal::{self, Clear, ClearType, EnterAlternateScreen, LeaveAlternateScreen},
};
use std::io::{self, IsTerminal, Write};
use unicode_width::UnicodeWidthStr;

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

fn wrap_text(text: &str, width: usize) -> Vec<String> {
    if width == 0 {
        return vec![String::new()];
    }
    let mut lines = Vec::new();
    for paragraph in text.split('\n') {
        let mut current = String::new();
        for word in paragraph.split_whitespace() {
            let candidate = if current.is_empty() {
                word.to_string()
            } else {
                format!("{current} {word}")
            };
            if candidate.width() <= width || current.is_empty() {
                current = candidate;
            } else {
                lines.push(current);
                current = word.to_string();
            }
        }
        lines.push(current);
    }
    lines
}

fn render(title: &str, yes: bool) -> Result<(), String> {
    let (cols, rows) = terminal::size().map_err(|e| e.to_string())?;
    let width = usize::from(cols);
    let height = usize::from(rows);
    let highlight = |label: &str| format!("\x1b[1;7m{label}\x1b[0m");
    let buttons = format!(
        "{}   {}",
        if yes {
            "[No]".into()
        } else {
            highlight("[No]")
        },
        if yes {
            highlight("[Yes]")
        } else {
            "[Yes]".into()
        }
    );
    let mut lines = wrap_text(title, width);
    lines.push(String::new());
    lines.push(buttons);
    lines.push(String::new());
    lines.push("←/→ select   Enter / Ctrl+C confirm   Esc cancel".into());
    let top_pad = height.saturating_sub(lines.len()) / 2;

    let mut stdout = io::stdout();
    execute!(stdout, Clear(ClearType::All), cursor::MoveTo(0, 0)).map_err(|e| e.to_string())?;
    for (i, line) in lines.iter().enumerate() {
        let row = top_pad + i;
        if row >= height {
            break;
        }
        let visible = strip_ansi_width(line);
        let col = width.saturating_sub(visible) / 2;
        execute!(stdout, cursor::MoveTo(col as u16, row as u16)).map_err(|e| e.to_string())?;
        write!(stdout, "{line}").map_err(|e| e.to_string())?;
    }
    stdout.flush().map_err(|e| e.to_string())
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

pub fn confirm(title: &str) -> Result<bool, String> {
    if !io::stdin().is_terminal() || !io::stdout().is_terminal() {
        return Err("Confirmation requires a terminal".into());
    }
    let _guard = RawGuard::enter()?;
    let mut yes = false;
    loop {
        render(title, yes)?;
        match event::read().map_err(|e| e.to_string())? {
            Event::Key(KeyEvent {
                code,
                modifiers,
                kind,
                ..
            }) if kind != KeyEventKind::Release => match code {
                KeyCode::Esc => return Ok(false),
                KeyCode::Char('c') if modifiers.contains(KeyModifiers::CONTROL) => {
                    return Ok(true);
                }
                KeyCode::Char('d') if modifiers.contains(KeyModifiers::CONTROL) => {
                    return Ok(false);
                }
                KeyCode::Enter => return Ok(yes),
                KeyCode::Left | KeyCode::Char('n' | 'N') => yes = false,
                KeyCode::Right | KeyCode::Char('y' | 'Y') => yes = true,
                _ => {}
            },
            Event::Resize(_, _) => {}
            _ => {}
        }
    }
}
