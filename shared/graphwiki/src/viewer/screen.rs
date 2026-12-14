use std::io::{self, Write};

use crossterm::{cursor, event, execute, queue, style, terminal};

use style::{Attribute, Color};
use unicode_width::UnicodeWidthChar;

use super::document::{Cell, Document, Style, Target};

pub struct Terminal;

impl Terminal {
    pub fn open() -> io::Result<Self> {
        style::force_color_output(true);
        terminal::enable_raw_mode()?;
        let terminal = Self;
        execute!(
            io::stdout(),
            terminal::EnterAlternateScreen,
            cursor::Hide,
            event::EnableMouseCapture
        )?;
        Ok(terminal)
    }
}

impl Drop for Terminal {
    fn drop(&mut self) {
        let _ = execute!(
            io::stdout(),
            event::DisableMouseCapture,
            cursor::Show,
            terminal::LeaveAlternateScreen
        );
        let _ = terminal::disable_raw_mode();
    }
}

const NAV: [(&str, char); 3] = [
    ("📚 w Wiki", 'w'),
    ("📓 j Journal", 'j'),
    ("🔙 b Back", 'b'),
];
const SEPARATOR: &str = "  ";
const READING_WIDTH: u16 = 66;

const TITLE: Color = Color::Rgb {
    r: 147,
    g: 184,
    b: 168,
};
const SUBHEADING: Color = Color::Rgb {
    r: 184,
    g: 174,
    b: 148,
};
const CODE: Color = Color::Rgb {
    r: 204,
    g: 168,
    b: 130,
};
const MUTED: Color = Color::Rgb {
    r: 132,
    g: 138,
    b: 146,
};
const LINK: Color = Color::Rgb {
    r: 126,
    g: 182,
    b: 194,
};
const SELECTED_FG: Color = Color::Rgb {
    r: 214,
    g: 232,
    b: 232,
};
const SELECTED_BG: Color = Color::Rgb {
    r: 46,
    g: 64,
    b: 74,
};
const BUTTON_FG: Color = Color::Rgb {
    r: 214,
    g: 240,
    b: 224,
};
const BUTTON_BG: Color = Color::Rgb {
    r: 44,
    g: 66,
    b: 56,
};
const BUTTON_SELECTED_FG: Color = Color::Rgb {
    r: 24,
    g: 36,
    b: 30,
};
const BUTTON_SELECTED_BG: Color = Color::Rgb {
    r: 147,
    g: 204,
    b: 176,
};

#[derive(Default)]
pub struct Viewport {
    left: u16,
    pub width: u16,
    pub height: u16,
    pub offset: usize,
}

impl Viewport {
    pub fn new(terminal_width: u16, height: u16) -> Self {
        let width = terminal_width.min(READING_WIDTH);
        Self {
            left: (terminal_width - width) / 2,
            width,
            height,
            offset: 0,
        }
    }

    pub fn column(&self, x: u16) -> Option<u16> {
        x.checked_sub(self.left).filter(|col| *col < self.width)
    }

    pub fn body_height(&self) -> usize {
        self.height.saturating_sub(1) as usize
    }
}

pub fn draw(
    document: &Document,
    view: &Viewport,
    selected: Option<usize>,
    message: &str,
) -> io::Result<()> {
    let mut output = Vec::new();
    queue!(
        output,
        terminal::BeginSynchronizedUpdate,
        style::SetAttribute(Attribute::Reset),
        terminal::Clear(terminal::ClearType::All),
        cursor::MoveTo(0, 0)
    )?;
    body(&mut output, document, view, selected)?;
    footer(&mut output, view, message)?;
    let mut stdout = io::stdout().lock();
    stdout.write_all(&output)?;
    stdout.flush()
}

fn body(
    output: &mut impl Write,
    document: &Document,
    view: &Viewport,
    selected: Option<usize>,
) -> io::Result<()> {
    for (row, cells) in document
        .rows
        .iter()
        .skip(view.offset)
        .take(view.body_height())
        .enumerate()
    {
        queue!(output, cursor::MoveTo(view.left, row as u16))?;
        print_row(output, cells, document, selected)?;
    }
    Ok(())
}

pub fn menu(editable: bool) -> String {
    let nav = NAV.map(|(label, _)| label).join(SEPARATOR);
    if editable {
        [nav.as_str(), "↕ select", "⏎ open", "✏ e", "🚪 q"].join(SEPARATOR)
    } else {
        [nav.as_str(), "↕ select", "⏎ open", "🚪 q"].join(SEPARATOR)
    }
}

fn footer(output: &mut impl Write, view: &Viewport, text: &str) -> io::Result<()> {
    queue!(
        output,
        style::SetAttribute(Attribute::Reset),
        cursor::MoveTo(view.left, view.height.saturating_sub(1)),
        style::SetForegroundColor(MUTED),
        style::Print(clipped(text, view.width)),
        style::ResetColor,
        terminal::EndSynchronizedUpdate
    )
}

fn clipped(text: &str, width: u16) -> String {
    let mut remaining = width as usize;
    text.chars()
        .filter(|c| !c.is_control())
        .take_while(|c| {
            let size = UnicodeWidthChar::width(*c).unwrap_or(0);
            if size > remaining {
                return false;
            }
            remaining -= size;
            true
        })
        .collect()
}

fn print_row(
    output: &mut impl Write,
    cells: &[Cell],
    document: &Document,
    selected: Option<usize>,
) -> io::Result<()> {
    for run in cells.chunk_by(|a, b| a.link == b.link && a.style == b.style) {
        print_run(output, run, document, selected)?;
    }
    Ok(())
}

fn print_run(
    output: &mut impl Write,
    run: &[Cell],
    document: &Document,
    selected: Option<usize>,
) -> io::Result<()> {
    let cell = &run[0];
    let look = appearance(cell, document, selected);
    queue!(
        output,
        style::SetAttribute(Attribute::Reset),
        style::SetForegroundColor(look.fg),
        style::SetBackgroundColor(look.bg)
    )?;
    for attr in look.attrs {
        queue!(output, style::SetAttribute(*attr))?;
    }
    let text: String = run.iter().map(|cell| cell.text).collect();
    if let Some(Target::Web(url)) = cell.link.map(|i| &document.links[i]) {
        let url: String = url.chars().filter(|c| !c.is_control()).collect();
        write!(output, "\x1b]8;;{url}\x1b\\{text}\x1b]8;;\x1b\\")
    } else {
        write!(output, "{text}")
    }
}

struct Look {
    fg: Color,
    bg: Color,
    attrs: &'static [Attribute],
}

fn appearance(cell: &Cell, document: &Document, selected: Option<usize>) -> Look {
    match cell.link {
        Some(link) => link_look(document, link, Some(link) == selected),
        None => Look {
            fg: color(cell.style),
            bg: Color::Reset,
            attrs: attributes(cell.style),
        },
    }
}

fn link_look(document: &Document, link: usize, active: bool) -> Look {
    if matches!(
        document.links.get(link),
        Some(Target::Make(_) | Target::Frame(_))
    ) {
        return button_look(active);
    }
    if active {
        Look {
            fg: SELECTED_FG,
            bg: SELECTED_BG,
            attrs: &[Attribute::Underlined],
        }
    } else {
        Look {
            fg: LINK,
            bg: Color::Reset,
            attrs: &[Attribute::Underlined],
        }
    }
}

fn button_look(active: bool) -> Look {
    if active {
        Look {
            fg: BUTTON_SELECTED_FG,
            bg: BUTTON_SELECTED_BG,
            attrs: &[Attribute::Bold],
        }
    } else {
        Look {
            fg: BUTTON_FG,
            bg: BUTTON_BG,
            attrs: &[Attribute::Bold],
        }
    }
}

fn color(style: Style) -> Color {
    match style {
        Style::Code => CODE,
        Style::Key | Style::Marker | Style::Quote => MUTED,
        _ => heading_color(style),
    }
}

fn heading_color(style: Style) -> Color {
    match style {
        Style::Title | Style::Heading1 => TITLE,
        Style::Heading2 | Style::Heading3 => SUBHEADING,
        _ => Color::Reset,
    }
}

fn attributes(style: Style) -> &'static [Attribute] {
    match style {
        Style::Title | Style::Heading1 | Style::Heading2 | Style::Heading3 | Style::Strong => {
            &[Attribute::Bold]
        }
        Style::Emphasis => &[Attribute::Italic],
        _ => &[],
    }
}

fn display_width(text: &str) -> u16 {
    text.chars()
        .map(|c| UnicodeWidthChar::width(c).unwrap_or(0) as u16)
        .sum()
}

pub fn nav_key(column: u16) -> Option<char> {
    let mut start = 0;
    for (label, key) in NAV {
        let end = start + display_width(label);
        if (start..end).contains(&column) {
            return Some(key);
        }
        start = end + display_width(SEPARATOR);
    }
    None
}

pub fn clicked(document: &Document, offset: usize, column: u16, row: u16) -> Option<usize> {
    let cells = document.rows.get(offset + row as usize)?;
    let mut position = 0;
    for cell in cells {
        position += cell.width;
        if (column as usize) < position {
            return cell.link;
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::Viewport;

    #[test]
    fn reading_column_uses_the_available_width_up_to_its_limit() {
        for (pane, left, width) in [
            (1, 0, 1),
            (65, 0, 65),
            (66, 0, 66),
            (67, 0, 66),
            (141, 37, 66),
        ] {
            let view = Viewport::new(pane, 24);
            assert_eq!((view.left, view.width), (left, width));
            assert_eq!(view.column(left), Some(0));
            assert_eq!(view.column(left + width - 1), Some(width - 1));
            assert_eq!(view.column(left + width), None);
        }
        assert_eq!(Viewport::new(141, 24).column(36), None);
    }
}
