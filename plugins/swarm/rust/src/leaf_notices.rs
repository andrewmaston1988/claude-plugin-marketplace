use serde_json::Value;

use crate::invocation::codex_sandbox;

pub const READS_PART_CEILING: usize = 12;

const FINAL_MESSAGE: &str =
    "Only your FINAL message is recorded as your result — put every finding in it; nothing said earlier is kept.";
const READS_LINE_HEAD: &str =
    "Your required reads are listed in the files below — run every command in them, one command per call, before you answer:";
const READS_TRUNCATED: &str =
    "  - …additional read-plan parts are omitted from this notice.";
const SEPARATOR: &str = "\n\n";

fn commit_line(sandbox: &str) -> &'static str {
    if sandbox == "workspace-write" {
        " Your git directory is already writable: run git add and git commit as plain commands, and never request escalation (require_escalated) — codex exec rejects it without running the command."
    } else {
        ""
    }
}

fn codex_tool_line(sandbox: &str, platform: &str) -> String {
    let base = if platform == "win32" {
        format!(
            "You have no Read/Grep/Glob/Edit/Write tools here — a shell only. Where this prompt names them, use PowerShell (Get-Content, rg, findstr) — Git's bash, sed, cat and grep cannot start in the codex sandbox; your sandbox is {sandbox}."
        )
    } else {
        format!(
            "You have no Read/Grep/Glob/Edit/Write tools here — a shell only. Where this prompt names them, use shell commands (type/cat, rg/findstr, sed -n); your sandbox is {sandbox}."
        )
    };
    format!("{base}{}", commit_line(sandbox))
}

fn reads_lines(read_files: &[String], omitted_read_parts: usize) -> String {
    if read_files.is_empty() {
        return String::new();
    }
    let count = read_files.len().min(READS_PART_CEILING);
    let mut lines = Vec::with_capacity(count + 2);
    lines.push(READS_LINE_HEAD.to_string());
    for p in &read_files[..count] {
        lines.push(format!("  - {p}"));
    }
    if omitted_read_parts > 0 || read_files.len() > count {
        lines.push(READS_TRUNCATED.to_string());
    }
    lines.join("\n")
}

/// Port of `leafNotices` (`src/leaf-notices.mjs:46-52`).
pub fn leaf_notices(
    runner: &str,
    sandbox: Option<&str>,
    platform: &str,
    read_files: &[String],
    omitted_read_parts: usize,
) -> String {
    if runner != "codex" {
        return FINAL_MESSAGE.to_string();
    }
    let mut parts = vec![FINAL_MESSAGE.to_string()];
    if let Some(sb) = sandbox.filter(|s| !s.is_empty()) {
        parts.push(codex_tool_line(sb, platform));
    }
    let reads = reads_lines(read_files, omitted_read_parts);
    if !reads.is_empty() {
        parts.push(reads);
    }
    parts.join("\n")
}

fn strip_reads_suffix(tail: &str) -> Option<&str> {
    let marker = format!("\n{READS_LINE_HEAD}");
    let idx = tail.rfind(&marker)?;
    let after = &tail[idx + marker.len()..];
    if after.is_empty()
        || after
            .strip_prefix('\n')
            .is_some_and(|rest| rest.lines().all(|l| l.starts_with("  - ") && l.len() > 4))
    {
        Some(&tail[..idx])
    } else {
        None
    }
}

fn block_at(text: &str) -> Option<usize> {
    let anchor = format!("{SEPARATOR}{FINAL_MESSAGE}");
    let at = text.rfind(&anchor)?;
    let tail = &text[at + anchor.len()..];
    if tail.is_empty() {
        return Some(at);
    }
    let (rest, had_reads) = match strip_reads_suffix(tail) {
        Some(r) => (r, true),
        None => (tail, false),
    };
    if had_reads && rest.is_empty() {
        return Some(at);
    }
    let marker = "your sandbox is ";
    let start = rest.find(marker)? + marker.len();
    let end = rest[start..].find('.')? + start;
    let sandbox = &rest[start..end];
    if sandbox.is_empty() || sandbox.chars().any(char::is_whitespace) {
        return None;
    }
    ["win32", "linux"]
        .iter()
        .any(|p| rest == format!("\n{}", codex_tool_line(sandbox, p)))
        .then_some(at)
}

/// Port of `withLeafNotices` (`src/leaf-notices.mjs:83-87`).
pub fn with_leaf_notices(
    prompt: &str,
    task: &Value,
    cfg: &Value,
    runner: &str,
    read_files: &[String],
    omitted_read_parts: usize,
) -> String {
    if block_at(prompt).is_some() {
        return prompt.to_string();
    }
    let sandbox = if runner == "codex" {
        codex_sandbox(task, cfg).ok()
    } else {
        None
    };
    let platform = crate::host::current_platform();
    format!(
        "{prompt}{SEPARATOR}{}",
        leaf_notices(runner, sandbox.as_deref(), platform, read_files, omitted_read_parts)
    )
}

/// Port of `withoutLeafNotices` (`src/leaf-notices.mjs:90-94`).
pub fn without_leaf_notices(prompt: &str) -> String {
    match block_at(prompt) {
        Some(at) => prompt[..at].to_string(),
        None => prompt.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn leaf_notices_idempotent_and_strips_cleanly() {
        let task = json!({ "write": true });
        let cfg = json!({});
        let reads = vec!["part1.txt".to_string(), "part2.txt".to_string()];
        let once = with_leaf_notices("Do the work.", &task, &cfg, "codex", &reads, 0);
        let twice = with_leaf_notices(&once, &task, &cfg, "codex", &reads, 0);
        assert_eq!(once, twice);
        assert!(once.contains("workspace-write"));
        assert!(once.contains("  - part1.txt"));
        assert_eq!(without_leaf_notices(&once), "Do the work.");
    }
}
