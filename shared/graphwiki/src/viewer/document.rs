use pulldown_cmark::{Event, HeadingLevel, LinkType, Options, Parser, Tag, TagEnd};
use unicode_width::UnicodeWidthChar;

use crate::{graph::Graph, page::Page};

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Target {
    Page(String),
    Web(String),
    Asset(String),
    Make(String),
    Frame(String),
    Missing(String),
}

#[derive(Clone, Copy, Default, PartialEq, Eq)]
pub enum Style {
    #[default]
    Plain,
    Title,
    Heading1,
    Heading2,
    Heading3,
    Strong,
    Emphasis,
    Code,
    Quote,
    Marker,
    Key,
}

#[derive(Clone, Copy, Default)]
struct Mark {
    style: Style,
    link: Option<usize>,
}

pub struct Cell {
    pub text: char,
    pub width: usize,
    pub link: Option<usize>,
    pub style: Style,
}

pub struct Document {
    pub rows: Vec<Vec<Cell>>,
    pub links: Vec<Target>,
    anchors: Vec<(usize, usize)>,
}

impl Default for Document {
    fn default() -> Self {
        Self {
            rows: vec![Vec::new()],
            links: Vec::new(),
            anchors: Vec::new(),
        }
    }
}

impl Document {
    pub fn anchor(&self, row: usize) -> (usize, usize) {
        self.anchors
            .get(row)
            .or_else(|| self.anchors.last())
            .copied()
            .unwrap_or_default()
    }

    pub fn row_at(&self, anchor: (usize, usize)) -> usize {
        self.anchors
            .partition_point(|start| *start <= anchor)
            .saturating_sub(1)
    }

    fn append(&mut self, text: &str, mark: Mark) {
        for character in text.chars() {
            match character {
                '\n' => self.rows.push(Vec::new()),
                '\t' => self.append("    ", mark),
                c => self.printable(c, mark),
            }
        }
    }

    fn printable(&mut self, text: char, mark: Mark) {
        if let Some(width) = UnicodeWidthChar::width(text).filter(|_| !text.is_control()) {
            self.rows.last_mut().unwrap().push(Cell {
                text,
                width,
                link: mark.link,
                style: mark.style,
            });
        }
    }

    fn styled(&mut self, text: &str, style: Style) {
        self.append(text, Mark { style, link: None });
    }

    fn space(&mut self, lines: usize) {
        let trailing = self.rows.iter().rev().take_while(|r| r.is_empty()).count();
        for _ in trailing..lines {
            self.rows.push(Vec::new());
        }
    }

    fn linked(&mut self, text: &str, target: Target) {
        let link = Some(self.links.len());
        self.links.push(target);
        self.append(
            text,
            Mark {
                link,
                ..Mark::default()
            },
        );
    }

    pub fn article(graph: &Graph, page: &Page, width: usize) -> Self {
        let mut document = Self::default();
        let mut events = parser(body(page)).peekable();
        let mut heading = leading_heading(&mut events);
        let mut markdown = Markdown::new(&mut document, graph, page);
        if heading.is_empty() || page.property("title").is_some_and(|t| t != label(&heading)) {
            markdown.document.styled(page.title(), Style::Title);
        } else {
            markdown.render(heading.drain(..), Style::Title);
        }
        markdown.document.space(2);
        markdown.properties();
        markdown.render(heading.into_iter().chain(events), Style::Plain);
        document.backlinks(graph, page);
        document.wrap(width)
    }

    fn backlinks(&mut self, graph: &Graph, page: &Page) {
        let title = page.title().to_lowercase();
        let mut backlinks = graph
            .pages
            .values()
            .filter(|p| !p.system() && p.references.contains(&title))
            .peekable();
        if backlinks.peek().is_some() {
            self.space(2);
            self.styled("🔗 Linked from\n", Style::Heading2);
        }
        for backlink in backlinks {
            self.styled("📄 ", Style::Marker);
            self.linked(&display_title(backlink), Target::Page(backlink.key()));
            self.space(1);
        }
    }

    pub fn catalogue(graph: &Graph, journals: bool, width: usize) -> Self {
        let mut document = Self::default();
        let (title, icon) = if journals {
            ("📓 Journal", "🗓 ")
        } else {
            ("📚 Wiki", "📄 ")
        };
        document.styled(title, Style::Title);
        document.space(2);
        let mut pages: Vec<_> = graph
            .pages
            .values()
            .filter(|p| !p.system() && p.journal() == journals)
            .collect();
        if journals {
            pages.reverse();
        }
        for page in pages {
            document.styled(icon, Style::Marker);
            document.linked(&display_title(page), Target::Page(page.key()));
            document.space(1);
        }
        if document.links.is_empty() {
            document.styled("📭 No published documents yet.", Style::Plain);
        }
        document.wrap(width)
    }

    fn wrap(mut self, width: usize) -> Self {
        while self.rows.last().is_some_and(Vec::is_empty) {
            self.rows.pop();
        }
        let lines = std::mem::take(&mut self.rows);
        for (number, line) in lines.into_iter().enumerate() {
            self.wrap_line(number, line, width.max(1));
        }
        self
    }

    fn wrap_line(&mut self, number: usize, line: Vec<Cell>, width: usize) {
        let mut row = Vec::new();
        let mut used = 0;
        self.anchors.push((number, 0));
        'cells: for (index, cell) in line.into_iter().enumerate() {
            while used + cell.width > width && !row.is_empty() {
                if cell.text == ' ' {
                    self.rows.push(std::mem::take(&mut row));
                    self.anchors.push((number, index + 1));
                    used = 0;
                    continue 'cells;
                }
                split_word(&mut self.rows, &mut row);
                self.anchors.push((number, index - row.len()));
                used = row.iter().map(|c| c.width).sum();
            }
            used += cell.width;
            row.push(cell);
        }
        self.rows.push(row);
    }
}

fn split_word(rows: &mut Vec<Vec<Cell>>, row: &mut Vec<Cell>) {
    let split = row.iter().rposition(|c| c.text == ' ');
    let rest = split
        .filter(|&i| row[..i].iter().any(|c| c.text != ' '))
        .map(|i| {
            let rest = row.split_off(i + 1);
            row.pop();
            rest
        })
        .unwrap_or_default();
    rows.push(std::mem::replace(row, rest));
}

fn body(page: &Page) -> &str {
    if page.properties.is_empty() {
        return &page.content;
    }
    let content = page.content.trim_start();
    let offset: usize = content
        .split_inclusive('\n')
        .take(page.properties.len())
        .map(str::len)
        .sum();
    &content[offset..]
}

fn leading_heading<'a>(events: &mut std::iter::Peekable<Parser<'a>>) -> Vec<Event<'a>> {
    let mut heading = Vec::new();
    if matches!(
        events.peek(),
        Some(Event::Start(Tag::Heading {
            level: HeadingLevel::H1,
            ..
        }))
    ) {
        for event in events.by_ref() {
            let end = matches!(event, Event::End(TagEnd::Heading(_)));
            heading.push(event);
            if end {
                break;
            }
        }
    }
    heading
}

fn label(heading: &[Event]) -> String {
    heading
        .iter()
        .filter_map(|e| match e {
            Event::Text(s) | Event::Code(s) => Some(s.as_ref()),
            Event::SoftBreak | Event::HardBreak => Some(" "),
            _ => None,
        })
        .collect()
}

fn display_title(page: &Page) -> String {
    if let Some(title) = page.property("title") {
        return title.to_owned();
    }
    let heading = leading_heading(&mut parser(body(page)).peekable());
    if heading.is_empty() {
        page.name.clone()
    } else {
        label(&heading)
    }
}

fn parser(markdown: &str) -> Parser<'_> {
    Parser::new_ext(markdown, Options::ENABLE_WIKILINKS | Options::ENABLE_TABLES)
}

struct Markdown<'a> {
    document: &'a mut Document,
    graph: &'a Graph,
    page: &'a Page,
    marks: Vec<Mark>,
    lists: Vec<Option<u64>>,
}

impl<'a> Markdown<'a> {
    fn new(document: &'a mut Document, graph: &'a Graph, page: &'a Page) -> Self {
        Self {
            document,
            graph,
            page,
            marks: Vec::new(),
            lists: Vec::new(),
        }
    }

    fn properties(&mut self) {
        let properties = &self.page.properties;
        for (key, value) in properties.iter().filter(|(k, _)| *k != "title") {
            self.document.styled(&format!("{key}  "), Style::Key);
            self.render(parser(value), Style::Plain);
            self.document.space(1);
        }
    }

    fn render<'b>(&mut self, events: impl Iterator<Item = Event<'b>>, base: Style) {
        self.marks.push(Mark {
            style: base,
            link: None,
        });
        for event in events {
            let mark = *self.marks.last().unwrap();
            match event {
                Event::Start(tag) => self.start(tag, mark),
                Event::End(tag) => self.end(tag),
                _ => self.text(event, mark),
            }
        }
        self.marks.pop();
    }

    fn text(&mut self, event: Event, mark: Mark) {
        match event {
            Event::Text(s) | Event::Html(s) | Event::InlineHtml(s) => {
                self.document.append(&s, mark)
            }
            Event::Code(s) => self.document.append(
                &s,
                Mark {
                    style: Style::Code,
                    ..mark
                },
            ),
            _ => self.separator(event, mark),
        }
    }

    fn separator(&mut self, event: Event, mark: Mark) {
        match event {
            Event::HardBreak => self.document.append("\n", mark),
            Event::SoftBreak => self.document.append(" ", mark),
            Event::Rule => self.document.space(2),
            _ => (),
        }
    }

    fn link_mark(&mut self, tag: &Tag, mut mark: Mark) -> Mark {
        match tag {
            Tag::Link {
                link_type,
                dest_url,
                ..
            } => {
                let target = resolve(self.graph, self.page, *link_type, dest_url);
                mark.link = Some(self.document.links.len());
                self.document.links.push(target);
                self.start_action(mark);
            }
            Tag::Image { dest_url, .. } if mark.link.is_none() => {
                mark.link = Some(self.document.links.len());
                self.document.links.push(media_target(dest_url));
                self.document.append("🖼 ", mark);
            }
            _ => (),
        }
        mark
    }

    fn start(&mut self, tag: Tag, mark: Mark) {
        let mut mark = self.link_mark(&tag, mark);
        if mark.style != Style::Title {
            mark.style = style_of(&tag).unwrap_or(mark.style);
        }
        self.marks.push(mark);
        self.start_block(tag);
    }

    fn start_block(&mut self, tag: Tag) {
        match tag {
            Tag::List(start) => self.lists.push(start),
            Tag::Item => self.item(),
            Tag::TableCell => self.cell_separator(),
            _ => (),
        }
    }

    fn start_action(&mut self, mark: Mark) {
        if matches!(
            mark.link.map(|i| &self.document.links[i]),
            Some(Target::Make(_) | Target::Frame(_))
        ) {
            self.document.append(" ⚡ ", mark);
        }
    }

    fn action_label(&mut self, tag: &TagEnd, mark: Mark) {
        if *tag != TagEnd::Link {
            return;
        }
        if let Some(Target::Make(name) | Target::Frame(name)) =
            mark.link.map(|i| &self.document.links[i])
        {
            self.document.append(&format!(" · {name} "), mark);
        }
    }

    fn end(&mut self, tag: TagEnd) {
        let mark = self.marks.pop().unwrap();
        self.action_label(&tag, mark);
        if matches!(tag, TagEnd::List(_)) {
            self.lists.pop();
        }
        let spacing = match tag {
            TagEnd::Paragraph
            | TagEnd::Heading(_)
            | TagEnd::CodeBlock
            | TagEnd::Table
            | TagEnd::List(_) => 2,
            TagEnd::TableHead | TagEnd::TableRow | TagEnd::Item => 1,
            _ => 0,
        };
        self.document.space(spacing);
    }

    fn item(&mut self) {
        self.document.space(1);
        let indent = "  ".repeat(self.lists.len().saturating_sub(1));
        let marker = match self.lists.last_mut().and_then(Option::as_mut) {
            Some(number) => {
                let marker = format!("{number}.");
                *number = number.saturating_add(1);
                marker
            }
            None => "•".into(),
        };
        self.document
            .styled(&format!("{indent}{marker} "), Style::Marker);
    }

    fn cell_separator(&mut self) {
        if self.document.rows.last().is_some_and(|r| !r.is_empty()) {
            self.document.styled("  │  ", Style::Marker);
        }
    }
}

fn style_of(tag: &Tag) -> Option<Style> {
    match tag {
        Tag::Heading { level, .. } => Some(heading(*level)),
        Tag::BlockQuote(_) => Some(Style::Quote),
        Tag::CodeBlock(_) => Some(Style::Code),
        _ => inline_style(tag),
    }
}

fn inline_style(tag: &Tag) -> Option<Style> {
    match tag {
        Tag::Strong | Tag::TableHead => Some(Style::Strong),
        Tag::Emphasis => Some(Style::Emphasis),
        _ => None,
    }
}

fn heading(level: HeadingLevel) -> Style {
    [Style::Heading1, Style::Heading2, Style::Heading3][(level as usize).min(3) - 1]
}

fn scheme_target(target: &str) -> Option<Target> {
    if let Some(name) = target.strip_prefix("make:") {
        return Some(Target::Make(name.into()));
    }
    if let Some(name) = target.strip_prefix("frame:") {
        return Some(Target::Frame(name.into()));
    }
    web_target(target)
}

fn web_target(target: &str) -> Option<Target> {
    (target.starts_with("https://") || target.starts_with("http://"))
        .then(|| Target::Web(target.into()))
}

fn media_target(target: &str) -> Target {
    if let Some(web) = web_target(target) {
        return web;
    }
    if target.starts_with("../assets/") {
        return Target::Asset(target.into());
    }
    Target::Missing(target.into())
}

fn resolve(graph: &Graph, page: &Page, kind: LinkType, target: &str) -> Target {
    if let Some(action) = scheme_target(target) {
        return action;
    }
    if matches!(kind, LinkType::WikiLink { .. }) {
        return graph
            .resolve(target)
            .map(|p| Target::Page(p.key()))
            .unwrap_or_else(|| Target::Missing(target.into()));
    }
    relative(graph, page, target)
        .map(|p| Target::Page(p.key()))
        .unwrap_or_else(|| media_target(target))
}

fn relative<'a>(graph: &'a Graph, page: &Page, target: &str) -> Option<&'a Page> {
    let path = target.split('#').next()?.trim_end_matches(".md");
    let key = match path.strip_prefix("../") {
        Some(path) => path.to_string(),
        None => format!("{}/{}", page.directory, path.trim_start_matches("./")),
    };
    graph.pages.get(&key)
}

#[cfg(test)]
mod tests {
    use super::{Document, Graph, Page, Style, Target};

    fn graph() -> Graph {
        let mut graph = Graph::default();
        for (name, body) in [
            ("score", "title:: Score\nsources:: [[Singer|Archive]]\n\n# Score\n\n## Music\n\n**Listen** to [[Singer|her song]], [notes](https://example.org) or `[[literal]]`."),
            ("singer", "title:: Singer\n\nThe singer."),
            ("untitled", "# *Office* music\n\n1. First\n2. Second"),
        ] {
            let page = Page::parse("pages", name.into(), body.into()).unwrap();
            graph.pages.insert(page.key(), page);
        }
        graph
    }

    fn lines(doc: &Document) -> Vec<String> {
        doc.rows
            .iter()
            .map(|r| r.iter().map(|c| c.text).collect())
            .collect()
    }

    #[test]
    fn article_renders_title_once_and_displays_markdown() {
        let graph = graph();
        let doc = Document::article(&graph, &graph.pages["pages/score"], 80);
        let text = lines(&doc);
        assert_eq!(text[0], "Score");
        assert_eq!(text.iter().filter(|s| *s == "Score").count(), 1);
        assert!(text.contains(&"sources  Archive".into()));
        assert!(text.contains(&"Music".into()));
        assert_eq!(
            text.last().unwrap(),
            "Listen to her song, notes or [[literal]]."
        );
    }

    #[test]
    fn action_links_show_the_actual_target_in_properties_and_body() {
        let page = Page::parse(
            "pages",
            "scene".into(),
            "launch:: [Play](make:moment-open) · [Rehearse](frame:moment-baku)\n\n[Check](make:test)".into(),
        )
        .unwrap();
        let doc = Document::article(&graph(), &page, 80);
        assert_eq!(
            doc.links,
            [
                Target::Make("moment-open".into()),
                Target::Frame("moment-baku".into()),
                Target::Make("test".into())
            ]
        );
        assert!(lines(&doc)
            .contains(&"launch   ⚡ Play · moment-open  ·  ⚡ Rehearse · moment-baku ".into()));
    }

    #[test]
    fn targets_match_visible_labels() {
        let graph = graph();
        let doc = Document::article(&graph, &graph.pages["pages/score"], 80);
        assert_eq!(
            doc.links,
            [
                Target::Page("pages/singer".into()),
                Target::Page("pages/singer".into()),
                Target::Web("https://example.org".into()),
            ]
        );
        let selected: String = doc
            .rows
            .iter()
            .flatten()
            .filter(|c| c.link == Some(1))
            .map(|c| c.text)
            .collect();
        assert_eq!(selected, "her song");
    }

    #[test]
    fn wrapping_keeps_wide_link_labels_selectable() {
        let page = Page::parse(
            "pages",
            "test".into(),
            "[one 曲集](https://example.org)".into(),
        )
        .unwrap();
        let doc = Document::article(&Graph::default(), &page, 5);
        assert_eq!(lines(&doc), ["test", "", "one", "曲集"]);
        assert!(doc.rows[3]
            .iter()
            .all(|c| c.link == Some(0) && c.width == 2));
    }

    #[test]
    fn reading_position_follows_source_cells_across_reflow() {
        let render = |width| {
            let mut doc = Document::default();
            doc.styled("one 曲集 words\n\n12345678", Style::Plain);
            doc.wrap(width)
        };
        let narrow = render(5);
        let wide = render(9);
        assert_eq!(lines(&narrow), ["one", "曲集", "words", "", "12345", "678"]);
        assert_eq!(lines(&wide), ["one 曲集", "words", "", "12345678"]);
        assert_eq!(narrow.anchor(2), (0, 7));
        assert_eq!(wide.row_at(narrow.anchor(1)), 0);
        assert_eq!(narrow.row_at(wide.anchor(1)), 2);
        assert_eq!(narrow.row_at(wide.anchor(2)), 3);
        assert_eq!(narrow.anchor(5), (2, 5));
        assert_eq!(wide.row_at(narrow.anchor(5)), 3);
    }

    #[test]
    fn catalogue_and_article_use_the_leading_heading_without_a_title_property() {
        let graph = graph();
        assert!(lines(&Document::catalogue(&graph, false, 80)).contains(&"📄 Office music".into()));
        let doc = Document::article(&graph, &graph.pages["pages/untitled"], 80);
        assert_eq!(lines(&doc), ["Office music", "", "1. First", "2. Second"]);
        assert!(doc.rows[0].iter().all(|c| c.style == Style::Title));
    }
}
