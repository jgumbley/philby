mod document;
mod editor;
mod screen;

use std::{path::Path, time::Duration};

use crossterm::{
    event::{self, Event, KeyCode, KeyEventKind, MouseButton, MouseEventKind},
    terminal,
};

use crate::{graph::Graph, page::Page, publish, Result};
use document::{Document, Target};
pub use editor::run_from_env as edit_from_env;
use editor::FrameEditor;

#[derive(Clone, Default)]
struct Location {
    page: Option<String>,
    journals: bool,
    anchor: (usize, usize),
}

fn start_location(graph: &Graph, page: Option<String>) -> Result<Location> {
    if let Some(key) = &page {
        if !graph.pages.contains_key(key) {
            return Err(format!("Unknown preview page: {key}"));
        }
    }
    Ok(Location {
        page,
        ..Location::default()
    })
}

struct Viewer {
    graph: Graph,
    preview: bool,
    editor: Option<FrameEditor>,
    location: Location,
    history: Vec<Location>,
    selected: Option<usize>,
    view: screen::Viewport,
    message: String,
}

pub fn run(root: &Path) -> Result<()> {
    let graph = load(root)?;
    let location = start_location(&graph, std::env::var("PHILBY_PREVIEW_PAGE").ok())?;
    let _terminal = screen::Terminal::open().map_err(|e| e.to_string())?;
    let mut viewer = Viewer {
        graph,
        editor: FrameEditor::from_env(),
        location,
        preview: std::env::var("PHILBY_WIKI_PREVIEW").as_deref() == Ok("1"),
        history: Vec::new(),
        selected: None,
        view: screen::Viewport::default(),
        message: String::new(),
    };
    viewer.run(root).map_err(|e| e.to_string())
}

fn load(root: &Path) -> Result<Graph> {
    publish::require_complete(root)?;
    let graph = Graph::load(root)?;
    graph.validate()?;
    Ok(graph)
}

fn outcome(result: Result<String>) -> String {
    match result {
        Ok(message) | Err(message) => message,
    }
}

fn unresolved(target: &str) -> String {
    format!("⚠️ Unresolved link: {target}")
}

fn link_notice(target: &Target) -> String {
    match target {
        Target::Web(url) => format!("🌐 Ctrl+click to open source: {url}"),
        Target::Missing(target) => unresolved(target),
        _ => String::new(),
    }
}

fn preview_reference(editor: &FrameEditor, target: &Target) -> Result<()> {
    match target {
        Target::Page(key) => editor.preview("page", key),
        Target::Web(url) => editor.preview("web", url),
        Target::Missing(name) => editor.preview("missing", name),
        _ => unreachable!(),
    }
}

fn next_event() -> std::io::Result<Option<Event>> {
    loop {
        let input = next_input()?;
        if input.as_ref().is_none_or(handles) {
            return Ok(input);
        }
    }
}

fn next_input() -> std::io::Result<Option<Event>> {
    if event::poll(Duration::from_secs(1))? {
        event::read().map(Some)
    } else {
        Ok(None)
    }
}

fn quits(key: event::KeyEvent) -> bool {
    key.code == KeyCode::Char('q')
        || (key.code == KeyCode::Char('c') && key.modifiers == event::KeyModifiers::CONTROL)
}

fn handles(input: &Event) -> bool {
    match input {
        Event::Mouse(mouse) => matches!(
            mouse.kind,
            MouseEventKind::ScrollUp
                | MouseEventKind::ScrollDown
                | MouseEventKind::Down(MouseButton::Left)
        ),
        Event::Key(key) => key.kind == KeyEventKind::Press,
        Event::Resize(..) => true,
        _ => false,
    }
}

impl Viewer {
    fn run(&mut self, root: &Path) -> std::io::Result<()> {
        loop {
            let document = self.draw()?;
            if !self.input(next_event()?, &document, root) {
                return Ok(());
            }
        }
    }

    fn input(&mut self, event: Option<Event>, document: &Document, root: &Path) -> bool {
        match event {
            Some(event) => self.event(event, document, root),
            None => {
                self.refresh(root);
                true
            }
        }
    }

    fn draw(&mut self) -> std::io::Result<Document> {
        let (width, height) = terminal::size()?;
        self.view = screen::Viewport::new(width, height);
        let document = self.document(self.view.width as usize);
        self.view.offset = document
            .row_at(self.location.anchor)
            .min(document.rows.len().saturating_sub(self.view.body_height()));
        let footer = if self.message.is_empty() {
            screen::menu(self.editor.is_some() && self.editable_page().is_some())
        } else {
            self.message.clone()
        };
        screen::draw(&document, &self.view, self.selected, &footer)?;
        Ok(document)
    }

    fn document(&self, width: usize) -> Document {
        if let Some(page) = self.current_page() {
            return Document::article(&self.graph, page, width);
        }
        Document::catalogue(&self.graph, self.location.journals, width)
    }

    fn current_page(&self) -> Option<&Page> {
        self.graph.pages.get(self.location.page.as_ref()?)
    }

    fn editable_page(&self) -> Option<&Page> {
        self.current_page().filter(|page| !page.system())
    }

    fn edit(&self, root: &Path) -> Result<()> {
        let page = self
            .editable_page()
            .ok_or("Open an article or journal entry to edit.")?;
        let editor = self
            .editor
            .as_ref()
            .ok_or("Open the wiki in a Philby frame to edit.")?;
        editor.open(root, page)
    }

    fn event(&mut self, event: Event, document: &Document, root: &Path) -> bool {
        match event {
            Event::Key(key) => {
                self.key(key.code, document, root);
                !quits(key)
            }
            Event::Mouse(mouse) => {
                self.mouse(mouse, document);
                true
            }
            _ => true,
        }
    }

    fn key(&mut self, key: KeyCode, document: &Document, root: &Path) {
        match key {
            KeyCode::Char(key @ ('w' | 'j' | 'b')) => self.nav(key),
            KeyCode::Char('e') => self.message = self.edit(root).err().unwrap_or_default(),
            KeyCode::Char('r') => self.refresh(root),
            _ => self.navigation_key(key, document),
        }
    }

    fn navigation_key(&mut self, key: KeyCode, document: &Document) {
        match key {
            KeyCode::Backspace => self.back(),
            KeyCode::Tab | KeyCode::Down | KeyCode::Up => {
                self.select_link(document, key == KeyCode::Up)
            }
            KeyCode::Enter => self.activate(self.selected, document, false),
            _ => self.scroll_key(key, document),
        }
    }

    fn scroll_key(&mut self, key: KeyCode, document: &Document) {
        let page = self.view.body_height() as isize;
        match key {
            KeyCode::PageUp => self.scroll(-page, document),
            KeyCode::PageDown => self.scroll(page, document),
            _ => (),
        }
    }

    fn scroll(&mut self, delta: isize, document: &Document) {
        let last = document.rows.len().saturating_sub(self.view.body_height());
        let offset = self.view.offset.saturating_add_signed(delta).min(last);
        self.location.anchor = document.anchor(offset);
    }

    fn navigate(&mut self, location: Location) {
        self.history.push(self.location.clone());
        self.location = location;
        self.selected = None;
        self.message.clear();
    }

    fn back(&mut self) {
        if let Some(location) = self.history.pop() {
            self.location = location;
            self.selected = None;
            self.message.clear();
        }
    }

    fn refresh(&mut self, root: &Path) {
        match load(root) {
            Ok(graph) => self.update_graph(graph),
            Err(error) => self.message = error,
        }
    }

    fn update_graph(&mut self, graph: Graph) {
        let unchanged = self
            .graph
            .pages
            .iter()
            .map(|(key, page)| (key, &page.content))
            .eq(graph.pages.iter().map(|(key, page)| (key, &page.content)));
        if unchanged {
            return;
        }
        self.graph = graph;
        self.selected = None;
        self.message.clear();
    }

    fn select_link(&mut self, document: &Document, previous: bool) {
        if document.links.is_empty() {
            return;
        }
        let next = if previous {
            self.selected
                .and_then(|i| i.checked_sub(1))
                .unwrap_or(document.links.len() - 1)
        } else {
            self.selected.map_or(0, |i| (i + 1) % document.links.len())
        };
        self.selected = Some(next);
        self.message.clear();
        let row = document
            .rows
            .iter()
            .position(|row| row.iter().any(|cell| cell.link == Some(next)))
            .unwrap_or(0);
        let last = self.view.height.saturating_sub(2) as usize;
        self.location.anchor =
            document.anchor(self.view.offset.clamp(row.saturating_sub(last), row));
    }

    fn action_context(&self) -> Result<(&Page, &FrameEditor)> {
        let page = self.current_page().ok_or("Open a page to run a target.")?;
        let editor = self
            .editor
            .as_ref()
            .ok_or("Open the wiki in a Philby frame to run a target.")?;
        Ok((page, editor))
    }

    fn action(&self, name: &str) -> Result<()> {
        let (page, editor) = self.action_context()?;
        if self.preview {
            return editor.preview_action(page, name);
        }
        editor.action(page, name)
    }

    fn send_action(&self, name: &str) -> Result<String> {
        let (page, editor) = self.action_context()?;
        editor.send_action(page, name)?;
        let status = format!("📡 Sent {name} to frame");
        if self.preview {
            editor.preview("frame", &status)?;
        }
        Ok(status)
    }

    fn activate(&mut self, link: Option<usize>, document: &Document, mouse: bool) {
        let Some(target) = link.and_then(|i| document.links.get(i)) else {
            return;
        };
        let preview = self.preview && mouse;
        if let Target::Asset(path) = target {
            self.message = self.asset_message(path, preview);
        } else {
            self.follow(target, preview);
        }
    }

    fn asset_message(&self, path: &str, preview: bool) -> String {
        match &self.editor {
            Some(editor) => editor.open_asset(path, preview).map_or_else(
                || unresolved(path),
                |result| result.err().unwrap_or_default(),
            ),
            None if preview => "Preview requires a Philby frame".into(),
            None => unresolved(path),
        }
    }

    fn preview_link(&self, target: &Target) -> Result<String> {
        let editor = self
            .editor
            .as_ref()
            .ok_or("Preview requires a Philby frame")?;
        preview_reference(editor, target).map(|()| String::new())
    }

    fn follow(&mut self, target: &Target, preview: bool) {
        if preview && !matches!(target, Target::Make(_) | Target::Frame(_)) {
            self.message = outcome(self.preview_link(target));
            return;
        }
        if let Target::Page(key) = target {
            return self.navigate(Location {
                page: Some(key.clone()),
                ..Location::default()
            });
        }
        self.message = self.target_message(target);
    }

    fn target_message(&self, target: &Target) -> String {
        match target {
            Target::Make(name) => self.action(name).err().unwrap_or_default(),
            Target::Frame(name) => outcome(self.send_action(name)),
            _ => link_notice(target),
        }
    }

    fn mouse(&mut self, mouse: event::MouseEvent, document: &Document) {
        match mouse.kind {
            MouseEventKind::ScrollUp => self.scroll(-3, document),
            MouseEventKind::ScrollDown => self.scroll(3, document),
            MouseEventKind::Down(MouseButton::Left) => self.click(mouse, document),
            _ => (),
        }
    }

    fn click(&mut self, mouse: event::MouseEvent, document: &Document) {
        let Some(column) = self.view.column(mouse.column) else {
            return;
        };
        if mouse.row == self.view.height.saturating_sub(1) {
            if let Some(key) = screen::nav_key(column).filter(|_| self.message.is_empty()) {
                self.nav(key);
            } else {
                self.message.clear();
            }
            return;
        }
        self.message.clear();
        self.activate(
            screen::clicked(document, self.view.offset, column, mouse.row),
            document,
            true,
        );
    }

    fn nav(&mut self, key: char) {
        if key == 'b' {
            self.back();
        } else {
            self.navigate(Location {
                journals: key == 'j',
                ..Location::default()
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{Graph, KeyCode, Location, Path, Viewer};
    use crate::page::Page;

    fn graph(content: &str) -> Graph {
        let page = Page::parse("journals", "2026-11-27".into(), content.into()).unwrap();
        let mut graph = Graph::default();
        graph.pages.insert(page.key(), page);
        graph
    }

    #[test]
    fn ctrl_c_and_q_quit_but_plain_c_does_not() {
        use crossterm::event::{KeyEvent, KeyModifiers};

        let c = KeyCode::Char('c');
        assert!(super::quits(KeyEvent::new(c, KeyModifiers::CONTROL)));
        assert!(super::quits(KeyCode::Char('q').into()));
        assert!(!super::quits(c.into()));
    }

    #[test]
    fn arrows_cycle_links_and_w_returns_to_the_wiki_list() {
        let mut viewer = Viewer {
            graph: Graph::default(),
            preview: false,
            editor: None,
            location: Location::default(),
            history: Vec::new(),
            selected: None,
            view: super::screen::Viewport::new(40, 3),
            message: String::new(),
        };
        for name in ["alpha", "beta", "gamma"] {
            let page = Page::parse("pages", name.into(), "Article body".into()).unwrap();
            viewer.graph.pages.insert(page.key(), page);
        }
        let wiki = viewer.document(40);
        for (key, expected) in [
            (KeyCode::Up, 2),
            (KeyCode::Down, 0),
            (KeyCode::Tab, 1),
            (KeyCode::Down, 2),
            (KeyCode::Up, 1),
        ] {
            viewer.key(key, &wiki, Path::new("."));
            assert_eq!(viewer.selected, Some(expected));
        }
        viewer.key(KeyCode::Enter, &wiki, Path::new("."));
        assert_eq!(viewer.location.page.as_deref(), Some("pages/beta"));
        let article = viewer.document(40);
        viewer.key(KeyCode::Down, &article, Path::new("."));
        assert_eq!(viewer.selected, None);
        viewer.key(KeyCode::Char('w'), &article, Path::new("."));
        assert!(viewer.location.page.is_none());
        assert!(!viewer.location.journals);
        assert_eq!(viewer.document(40).links, wiki.links);
    }

    #[test]
    fn unchanged_refresh_preserves_selection_and_changed_journal_updates_in_place() {
        let mut viewer = Viewer {
            graph: graph("Original evidence"),
            preview: false,
            editor: None,
            location: Location {
                page: Some("journals/2026-11-27".into()),
                journals: true,
                anchor: (3, 0),
            },
            history: Vec::new(),
            selected: Some(0),
            view: super::screen::Viewport::new(80, 24),
            message: "selected source".into(),
        };
        viewer.update_graph(graph("Original evidence"));
        assert_eq!(viewer.selected, Some(0));
        assert_eq!(viewer.message, "selected source");
        viewer.update_graph(graph("Original evidence\nNew search result"));
        assert_eq!(viewer.selected, None);
        assert_eq!(viewer.location.anchor, (3, 0));
        assert!(viewer
            .graph
            .pages
            .values()
            .next()
            .unwrap()
            .content
            .contains("New search result"));
    }
}
