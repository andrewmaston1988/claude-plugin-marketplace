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
        let trimmed = line.trim();
        if trimmed.is_empty() || line.len() > MAX_LINE_BYTES {
            continue;
        }
        if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
            if val.is_object() {
                out.push(val);
            }
        }
    }
    out
}
