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

fn render_list_item(raw: &str) -> String {
    let trimmed = raw.trim();
    for &(word, cls) in VERDICTS {
        let bold_lead = format!("**{word}**");
        if let Some(rest) = trimmed.strip_prefix(&bold_lead) {
            return format!(
                r#"<li><span class="badge {cls}">{word}</span>{}</li>"#,
                inline_fmt(rest)
            );
        }
    }
    format!("<li>{}</li>", inline_fmt(trimmed))
}

/// Lean standalone `report.md` -> `report.html` renderer.
/// Preserves XSS escaping, leading-only verdict badges, fenced code protection,
/// `path:line` citations, and operator-feel chips; never panics on malformed markdown.
pub fn render_markdown_to_html(markdown: &str, title: &str) -> String {
    let mut body = String::new();
    let mut in_code = false;
    let mut in_list = false;

    for line in markdown.lines() {
        let trimmed = line.trim_start();
        if trimmed.starts_with("```") {
            if in_list {
                body.push_str("</ul>\n");
                in_list = false;
            }
            if !in_code {
                body.push_str("<pre><code>");
                in_code = true;
            } else {
                body.push_str("</code></pre>\n");
                in_code = false;
            }
            continue;
        }
        if in_code {
            body.push_str(&escape_html(line));
            body.push('\n');
            continue;
        }
        if let Some(item) = trimmed.strip_prefix("- ").or_else(|| trimmed.strip_prefix("* ")) {
            if !in_list {
                body.push_str("<ul>\n");
                in_list = true;
            }
            body.push_str(&render_list_item(item));
            body.push('\n');
            continue;
        }
        if in_list {
            body.push_str("</ul>\n");
            in_list = false;
        }
        if trimmed.is_empty() {
            continue;
        }
        if let Some(h) = trimmed.strip_prefix("### ") {
            body.push_str(&format!("<h3>{}</h3>\n", inline_fmt(h)));
        } else if let Some(h) = trimmed.strip_prefix("## ") {
            body.push_str(&format!("<h2>{}</h2>\n", inline_fmt(h)));
        } else if let Some(h) = trimmed.strip_prefix("# ") {
            body.push_str(&format!("<h1>{}</h1>\n", inline_fmt(h)));
        } else {
            body.push_str(&format!("<p>{}</p>\n", inline_fmt(trimmed)));
        }
    }
    if in_code {
        body.push_str("</code></pre>\n");
    }
    if in_list {
        body.push_str("</ul>\n");
    }

    format!(
        "<!doctype html>\n<html lang=\"en\"><head><meta charset=\"utf-8\"><title>{}</title></head>\n<body>\n{}</body></html>\n",
        escape_html(title),
        body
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
