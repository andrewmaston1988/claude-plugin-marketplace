use regex::Regex;
use std::fs;
use std::path::Path;
use std::sync::OnceLock;

use crate::fsx;

const VERDICTS: &[(&str, &str)] = &[
    ("PROVEN", "b-proven"),
    ("CONFIRMED", "b-confirmed"),
    ("OPEN", "b-open"),
    ("REFUTED", "b-refuted"),
    ("OVERCLAIM", "b-overclaim"),
    ("UNVERIFIED", "b-unverif"),
];

const FEEL_CHIP: &str = r#"<span class="feel">operator-feel, unresolved</span>"#;

fn cite_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\b[\w./-]+\.[A-Za-z]{1,5}:\d+(?:-\d+)?\b").unwrap())
}

fn code_span_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"`([^`]+)`").unwrap())
}

fn feel_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)\*?operator-feel,?\s+unresolved\*?").unwrap())
}

fn bold_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\*\*([^*]+)\*\*").unwrap())
}

fn italic_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\*([^*\n]+)\*").unwrap())
}

pub fn escape_html(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            other => out.push(other),
        }
    }
    out
}

fn is_citation(s: &str) -> bool {
    let t = s.trim();
    cite_re()
        .find(t)
        .is_some_and(|m| m.start() == 0 && m.end() == t.len())
}

fn inline_fmt(text: &str) -> String {
    let mut held: Vec<String> = Vec::new();
    let escaped = escape_html(text);

    // Protect inline code spans (upgrading backticked path:line to <cite>)
    let t = code_span_re()
        .replace_all(&escaped, |caps: &regex::Captures<'_>| {
            let inner = &caps[1];
            let html = if is_citation(inner) {
                format!(r#"<cite class="cite">{inner}</cite>"#)
            } else {
                format!("<code>{inner}</code>")
            };
            let idx = held.len();
            held.push(html);
            format!("\x00{idx}\x00")
        })
        .into_owned();

    // Operator-feel chip
    let t = feel_re()
        .replace_all(&t, |_caps: &regex::Captures<'_>| {
            let idx = held.len();
            held.push(FEEL_CHIP.to_string());
            format!("\x00{idx}\x00")
        })
        .into_owned();

    // Bare path:line citations
    let t = cite_re()
        .replace_all(&t, |caps: &regex::Captures<'_>| {
            let idx = held.len();
            held.push(format!(r#"<cite class="cite">{}</cite>"#, &caps[0]));
            format!("\x00{idx}\x00")
        })
        .into_owned();

    let t = bold_re().replace_all(&t, "<strong>$1</strong>").into_owned();
    let mut t = italic_re().replace_all(&t, "<em>$1</em>").into_owned();

    for (idx, html) in held.iter().enumerate() {
        t = t.replace(&format!("\x00{idx}\x00"), html);
    }
    t
}

/// Opens the item; the list closes it, after any list inside it.
fn render_list_item(raw: &str) -> String {
    let trimmed = raw.trim();
    for &(word, cls) in VERDICTS {
        let bold_lead = format!("**{word}**");
        if let Some(rest) = trimmed.strip_prefix(&bold_lead) {
            return format!(
                r#"<li><span class="badge {cls}">{word}</span>{}"#,
                inline_fmt(rest)
            );
        }
    }
    format!("<li>{}", inline_fmt(trimmed))
}

const PAGE_CSS: &str = include_str!("run_page.css");

fn numbered_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^(\d+)[.)] +(.*)$").unwrap())
}

fn is_rule(t: &str) -> bool {
    t.len() >= 3 && ["-", "*", "_"].iter().any(|c| t.trim_matches(|x: char| c.starts_with(x)).is_empty())
}

/// The line under a table's headings: only bars, dashes, colons and spaces.
fn is_table_divider(line: &str) -> bool {
    let t = line.trim();
    t.starts_with('|') && t.contains("--") && t.chars().all(|c| matches!(c, '|' | '-' | ':' | ' '))
}

/// Cells of one table row. A bar inside a code span or after a backslash is text.
fn table_cells(line: &str) -> Vec<String> {
    let t = line.trim();
    let t = t.strip_prefix('|').unwrap_or(t);
    let mut cells = vec![String::new()];
    let mut in_code = false;
    let mut chars = t.chars().peekable();
    while let Some(c) = chars.next() {
        let last = cells.last_mut().expect("starts with one cell");
        match c {
            '\\' if chars.peek() == Some(&'|') => last.extend(chars.next()),
            '`' => {
                in_code = !in_code;
                last.push(c);
            }
            '|' if !in_code => cells.push(String::new()),
            _ => last.push(c),
        }
    }
    if cells.len() > 1 && cells.last().is_some_and(|c| c.trim().is_empty()) {
        cells.pop();
    }
    cells
}

fn table_row(line: &str, tag: &str) -> String {
    let cells: String = table_cells(line)
        .iter()
        .map(|c| format!("<{tag}>{}</{tag}>", inline_fmt(c.trim())))
        .collect();
    format!("<tr>{cells}</tr>\n")
}

/// The open paragraph and lists, closed when something else starts.
#[derive(Default)]
struct Flow {
    body: String,
    paragraph: Vec<String>,
    /// Indent and tag of each open list, outermost first. The last item of each is still open.
    lists: Vec<(usize, &'static str)>,
    item: String,
}

impl Flow {
    fn end_text(&mut self) {
        if !self.item.is_empty() {
            let item = std::mem::take(&mut self.item);
            self.body.push_str(&render_list_item(&item));
        }
        if !self.paragraph.is_empty() {
            let text = std::mem::take(&mut self.paragraph).join(" ");
            self.body.push_str(&format!("<p>{}</p>\n", inline_fmt(&text)));
        }
    }

    fn close_list(&mut self) {
        if let Some((_, tag)) = self.lists.pop() {
            self.body.push_str(&format!("</li>\n</{tag}>"));
        }
    }

    fn end_all(&mut self) {
        self.end_text();
        while !self.lists.is_empty() {
            self.close_list();
        }
    }

    fn list_item(&mut self, indent: usize, tag: &'static str, start: &str, text: &str) {
        self.end_text();
        while self.lists.last().is_some_and(|l| l.0 > indent || (l.0 == indent && l.1 != tag)) {
            self.close_list();
        }
        if self.lists.last().is_some_and(|l| l.0 == indent) {
            self.body.push_str("</li>\n");
        } else {
            let from = if start.is_empty() || start == "1" { String::new() } else { format!(" start=\"{start}\"") };
            self.body.push_str(&format!("<{tag}{from}>\n"));
            self.lists.push((indent, tag));
        }
        self.item = text.to_string();
    }

    fn block(&mut self, html: &str) {
        self.end_all();
        self.body.push_str(html);
    }
}

/// `report.md` or `digest.md` as a page of its own, styled for light and dark.
/// Escapes everything it is given, and draws malformed markdown as text; never panics.
pub fn render_markdown_to_html(markdown: &str, title: &str) -> String {
    let mut flow = Flow::default();
    let mut in_code = false;
    let mut lines = markdown.lines().peekable();

    while let Some(line) = lines.next() {
        let trimmed = line.trim_start();
        let indent = line.len() - trimmed.len();
        let text = trimmed.trim_end();
        if text.starts_with("```") {
            if in_code {
                flow.body.push_str("</code></pre>\n");
            } else {
                flow.block("<pre><code>");
            }
            in_code = !in_code;
        } else if in_code {
            flow.body.push_str(&escape_html(line));
            flow.body.push('\n');
        } else if text.is_empty() {
            flow.end_text();
        } else if is_rule(text) {
            flow.block("<hr>\n");
        } else if let Some(item) = text.strip_prefix("- ").or_else(|| text.strip_prefix("* ")) {
            flow.list_item(indent, "ul", "", item);
        } else if let Some(caps) = numbered_re().captures(text) {
            flow.list_item(indent, "ol", &caps[1], &caps[2]);
        } else if text.starts_with('|') && lines.peek().is_some_and(|next| is_table_divider(next)) {
            lines.next();
            flow.block("<div class=\"table\"><table>\n<thead>");
            flow.body.push_str(&table_row(text, "th"));
            flow.body.push_str("</thead>\n<tbody>\n");
            while let Some(row) = lines.next_if(|l| l.trim_start().starts_with('|')) {
                flow.body.push_str(&table_row(row, "td"));
            }
            flow.body.push_str("</tbody></table></div>\n");
        } else if let Some((tag, h)) = [("h3", "### "), ("h2", "## "), ("h1", "# ")]
            .iter()
            .find_map(|(tag, mark)| text.strip_prefix(mark).map(|h| (tag, h)))
        {
            flow.block(&format!("<{tag}>{}</{tag}>\n", inline_fmt(h)));
        } else if !flow.item.is_empty() {
            flow.item.push(' ');
            flow.item.push_str(text);
        } else {
            if indent == 0 && !flow.lists.is_empty() {
                flow.end_all();
            }
            flow.paragraph.push(text.to_string());
        }
    }
    flow.end_all();
    if in_code {
        flow.body.push_str("</code></pre>\n");
    }

    format!(
        "<!doctype html>\n<html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"><title>{}</title>\n<style>{PAGE_CSS}</style></head>\n<body>\n{}</body></html>\n",
        escape_html(title),
        flow.body
    )
}

/// Render `report.md` / `digest.md` in `results_dir` to sibling `.html` pages atomically,
/// returning the list of written HTML paths (`src/md_to_html.mjs:renderRunPages`).
pub fn render_run_pages(
    results_dir: &Path,
    report_path: Option<&Path>,
) -> Result<Vec<std::path::PathBuf>, String> {
    let mut written = Vec::new();
    let mut errors = Vec::new();
    let digest = results_dir.join("digest.md");
    if digest.exists() {
        match fs::read_to_string(&digest) {
            Ok(md) => {
                let html = render_markdown_to_html(&md, "Swarm Digest");
                let out = results_dir.join("digest.html");
                match fsx::write_text_atomic(&out, &html) {
                    Ok(()) => written.push(out),
                    Err(e) => errors.push(format!("write digest.html: {e}")),
                }
            }
            Err(e) => errors.push(format!("read {}: {e}", digest.display())),
        }
    }
    let default_report = results_dir.join("report.md");
    let rp = report_path.unwrap_or(&default_report);
    if rp.exists() {
        match fs::read_to_string(rp) {
            Ok(md) => {
                let html = render_markdown_to_html(&md, "Swarm Report");
                let out = rp.with_extension("html");
                match fsx::write_text_atomic(&out, &html) {
                    Ok(()) => written.push(out),
                    Err(e) => errors.push(format!("write report.html: {e}")),
                }
            }
            Err(e) => errors.push(format!("read {}: {e}", rp.display())),
        }
    }
    if !errors.is_empty() {
        return Err(errors.join("; "));
    }
    Ok(written)
}
