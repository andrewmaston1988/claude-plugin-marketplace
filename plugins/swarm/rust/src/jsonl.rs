use std::fs::File;
use std::io::{BufRead, BufReader, Read};
use std::path::Path;

use serde_json::Value;

/// Maximum single JSONL line length (16 MiB) to guard against runaway lines.
pub const MAX_LINE_BYTES: usize = 16 * 1024 * 1024;

/// Stream valid JSON object lines from a JSONL file, silently skipping blank or
/// torn/unparseable lines without allocating past `MAX_LINE_BYTES`.
pub fn for_each_json_line(path: &Path, mut visit: impl FnMut(Value)) -> std::io::Result<()> {
    let file = File::open(path)?;
    let mut reader = BufReader::new(file);
    let mut buf = Vec::new();
    let cap = (MAX_LINE_BYTES + 1) as u64;
    loop {
        buf.clear();
        let n = (&mut reader).take(cap).read_until(b'\n', &mut buf)?;
        if n == 0 {
            break;
        }
        if buf.len() > MAX_LINE_BYTES {
            // Drain remainder of the oversized line without retaining it.
            if !buf.ends_with(b"\n") {
                loop {
                    let avail = reader.fill_buf()?;
                    if avail.is_empty() {
                        break;
                    }
                    if let Some(pos) = avail.iter().position(|&b| b == b'\n') {
                        reader.consume(pos + 1);
                        break;
                    }
                    let len = avail.len();
                    reader.consume(len);
                }
            }
            continue;
        }
        let Ok(line) = std::str::from_utf8(&buf) else {
            continue;
        };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
            if val.is_object() {
                visit(val);
            }
        }
    }
    Ok(())
}

/// Parse valid JSON object lines from an in-memory JSONL string, skipping torn lines.
pub fn parse_json_lines(content: &str) -> Vec<Value> {
    let mut out = Vec::new();
    for line in content.split('\n') {
        if let Some(val) = parse_json_object_line(line) {
            out.push(val);
        }
    }
    out
}

/// Parse a single JSONL line into a JSON object, returning `None` for non-object or oversized/torn lines.
pub fn parse_json_object_line(line: &str) -> Option<Value> {
    if line.len() > MAX_LINE_BYTES {
        return None;
    }
    let trimmed = line.trim();
    if trimmed.is_empty() || !trimmed.starts_with('{') {
        return None;
    }
    let val = serde_json::from_str::<Value>(trimmed).ok()?;
    val.is_object().then_some(val)
}

/// Incremental newline-delimited line framer shared across all stream parsers.
#[derive(Debug, Default)]
pub struct LineFramer {
    buf: String,
}

impl LineFramer {
    pub fn push(&mut self, chunk: &str, mut on_line: impl FnMut(&str)) {
        self.buf.push_str(chunk);
        while let Some(pos) = self.buf.find('\n') {
            let line = self.buf[..pos].to_string();
            self.buf.drain(..=pos);
            on_line(&line);
        }
    }

    pub fn feed_lines(&mut self, chunk: &str) -> Vec<String> {
        let mut out = Vec::new();
        self.push(chunk, |l| out.push(l.to_string()));
        out
    }

    pub fn finish(&mut self, mut on_line: impl FnMut(&str)) {
        if !self.buf.is_empty() {
            let line = std::mem::take(&mut self.buf);
            on_line(&line);
        }
    }

    pub fn finish_line(&mut self) -> Option<String> {
        (!self.buf.is_empty()).then(|| std::mem::take(&mut self.buf))
    }
}
