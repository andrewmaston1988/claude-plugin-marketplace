//! Pages a run brings for the dashboard to show its answers in (`skills/swarm/templates.md`).
//! A saved page never changes: its name ends in a piece of its own hash.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use regex::Regex;
use serde_json::Value;

use crate::error::Error;
use crate::{fsx, sha256};

pub const MAX_BYTES: usize = 256 * 1024;
const UPDATE_CALL: &str = "swarm.onUpdate(";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Template {
    pub title: String,
    pub html: String,
}

fn rx(pattern: &str) -> Regex {
    Regex::new(pattern).expect("a fixed pattern")
}

static NAME: LazyLock<Regex> = LazyLock::new(|| rx(r"^[a-z0-9][a-z0-9-]*-[0-9a-f]{6}$"));
static TITLE: LazyLock<Regex> = LazyLock::new(|| rx(r"(?is)<title[^>]*>(.*?)</title>"));
static SRCSET: LazyLock<Regex> = LazyLock::new(|| rx(r#"(?i)\bsrcset\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)"#));
static OUTSIDE: LazyLock<Vec<(Regex, &str)>> = LazyLock::new(|| {
    const INLINE: &str = "put the file's text in the page, or its bytes in a data: address";
    vec![
        (rx(r"(?i)<link\b"), "<link> loads nothing here: put the styles in a <style> block"),
        (rx(r"(?i)<base\b"), "<base> has no use here: remove it"),
        (rx(r"(?i)<iframe\b"), "<iframe> is not allowed: draw the content in this page"),
        (rx(r"(?i)<meta[^>]*\bhttp-equiv\b"), "<meta http-equiv> is not allowed: the dashboard sets the page's rules"),
        (rx(r"(?i)@import\b"), "@import loads nothing here: put the styles in a <style> block"),
        (rx(r#"(?i)\b(?:src|action)\s*=\s*["']?\s*(?:https?:)?//"#), INLINE),
        (rx(r#"(?i)\burl\(\s*["']?\s*(?:https?:)?//"#), INLINE),
    ]
});

pub fn is_name(name: &str) -> bool {
    NAME.is_match(name)
}

pub fn dir(home: &Path) -> PathBuf {
    home.join("templates")
}

fn line_of(text: &str, at: usize) -> usize {
    text[..at].matches('\n').count() + 1
}

fn plain_title(raw: &str) -> String {
    let text = raw
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&amp;", "&");
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn title_of(html: &str) -> Option<String> {
    let title = plain_title(TITLE.captures(html)?.get(1)?.as_str());
    (!title.is_empty()).then_some(title)
}

fn loads_from_outside(address: &str) -> bool {
    let a = address.to_ascii_lowercase();
    a.starts_with("//") || a.starts_with("http:") || a.starts_with("https:")
}

/// Every rule a page breaks, each with its line and the fix. The frame keeps a page in; this only
/// tells its author early, so an edited copy that skips it is no less safe.
pub fn check(html: &str) -> Result<String, Vec<String>> {
    let mut problems: Vec<(usize, String)> = Vec::new();
    let title = title_of(html);
    if title.is_none() {
        problems.push((1, "no <title>: the dashboard shows it as the page's name, e.g. <title>Review</title>".into()));
    }
    if !html.contains(UPDATE_CALL) {
        problems.push((1, format!("no {UPDATE_CALL}: that call hands the page its answers, e.g. swarm.onUpdate((run) => {{ … }})")));
    }
    for (pattern, fix) in OUTSIDE.iter() {
        problems.extend(pattern.find_iter(html).map(|m| (line_of(html, m.start()), (*fix).to_string())));
    }
    for m in SRCSET.captures_iter(html) {
        let list = m[1].trim_matches(['"', '\'']);
        if list.split([',', ' ', '\n', '\t']).any(loads_from_outside) {
            problems.push((line_of(html, m.get(0).map_or(0, |all| all.start())), "srcset may hold data: addresses only".into()));
        }
    }
    problems.sort_by_key(|(line, _)| *line);
    match title {
        Some(title) if problems.is_empty() => Ok(title),
        _ => Err(problems.into_iter().map(|(line, text)| format!("line {line}: {text}")).collect()),
    }
}

fn slug(file: &Path) -> Option<String> {
    let name = file.file_name()?.to_string_lossy().to_ascii_lowercase();
    let stem = name.rsplit_once('.').map_or(name.as_str(), |(stem, _)| stem);
    let words: Vec<&str> = stem.split(|c: char| !c.is_ascii_alphanumeric()).filter(|w| !w.is_empty()).collect();
    (!words.is_empty()).then(|| words.join("-"))
}

/// Check a page and keep a copy of it. The same page gives the same name on every machine.
pub fn author(home: &Path, file: &Path) -> Result<String, Error> {
    let shown = file.display();
    let bytes = fs::read(file).map_err(|e| Error::new(format!("cannot read {shown}: {e}")))?;
    if bytes.len() > MAX_BYTES {
        return Err(Error::new(format!(
            "{shown} is {} KB; a template may be at most {} KB — leave out large pictures",
            bytes.len().div_ceil(1024),
            MAX_BYTES / 1024
        )));
    }
    let text = String::from_utf8(bytes).map_err(|e| {
        let good = e.utf8_error().valid_up_to();
        let line = e.as_bytes()[..good].iter().filter(|b| **b == b'\n').count() + 1;
        Error::new(format!("{shown} is not UTF-8 text\n  - line {line}: save the file as UTF-8"))
    })?;
    let html = text.trim_start_matches('\u{feff}').replace("\r\n", "\n").replace('\r', "\n");
    check(&html).map_err(|p| Error::new(format!("{shown} is not a template yet:\n  - {}", p.join("\n  - "))))?;
    let slug = slug(file).ok_or_else(|| {
        Error::new(format!("{shown} has no name to use: give the file one with a letter or a digit, e.g. review-board.html"))
    })?;
    let name = format!("{slug}-{}", &sha256::hex(html.as_bytes())[..6]);
    let path = dir(home).join(format!("{name}.html"));
    match fs::read(&path) {
        Ok(saved) if saved == html.as_bytes() => {}
        Ok(_) => {
            return Err(Error::new(format!(
                "{} already holds a different page — change this one a little, or rename its file",
                path.display()
            )));
        }
        Err(_) => fsx::write_text_atomic(&path, &html)?,
    }
    Ok(name)
}

pub fn load(home: &Path, name: &str) -> Option<Template> {
    if !is_name(name) {
        return None;
    }
    let html = fs::read_to_string(dir(home).join(format!("{name}.html"))).ok()?;
    let title = title_of(&html).unwrap_or_else(|| name.to_string());
    Some(Template { title, html })
}

pub fn names(home: &Path) -> Vec<String> {
    let mut found: Vec<String> = fs::read_dir(dir(home))
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| e.file_name().to_str()?.strip_suffix(".html").map(str::to_string))
        .filter(|name| is_name(name))
        .collect();
    found.sort();
    found
}

/// Refuse a manifest whose template is not saved here. A badly shaped `template` is the loader's to explain.
pub fn refuse_unknown(raw: &Value, home: &Path) -> Result<(), Error> {
    let Some(name) = raw.pointer("/template/use").and_then(Value::as_str) else {
        return Ok(());
    };
    if load(home, name).is_some() {
        return Ok(());
    }
    let saved = names(home);
    let list = if saved.is_empty() { "none yet".to_string() } else { saved.join(", ") };
    Err(Error::new(format!(
        "template.use names '{name}', which is not saved in {} (saved: {list}) — run `swarm template --author <file.html>` and use the name it prints",
        dir(home).display()
    )))
}

#[cfg(test)]
#[path = "template_tests.rs"]
mod tests;
