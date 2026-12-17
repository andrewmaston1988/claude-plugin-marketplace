use regex::Regex;
use serde_json::{Map, Value, json};
use std::borrow::Cow;
use std::io::{self, Read};
use std::sync::OnceLock;

pub const SWARM_SKILLS: &[&str] = &["swarm", "orchestrating-agents", "executing-swarms"];
pub const SWARM_SKILLS_PATTERN: &str = "swarm|orchestrating-agents|executing-swarms";

pub fn read_stdin() -> String {
    let mut buf = String::new();
    let _ = io::stdin().lock().read_to_string(&mut buf);
    buf
}

pub fn read_raw(stdin_opt: Option<&str>) -> Cow<'_, str> {
    match stdin_opt {
        Some(s) => Cow::Borrowed(s),
        None => Cow::Owned(read_stdin()),
    }
}

pub fn read_json_payload(stdin_opt: Option<&str>) -> Option<Value> {
    parse_json(&read_raw(stdin_opt))
}

pub fn parse_json(raw: &str) -> Option<Value> {
    serde_json::from_str::<Value>(raw).ok()
}

pub fn str_field<'a>(val: &'a Value, key: &str) -> Option<&'a str> {
    val.as_object()?.get(key)?.as_str()
}

pub fn bool_field(val: &Value, key: &str) -> bool {
    val.as_object()
        .and_then(|o| o.get(key))
        .and_then(Value::as_bool)
        == Some(true)
}

pub fn session_id(payload: &Value) -> String {
    match payload.as_object().and_then(|o| o.get("session_id")) {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        Some(Value::Bool(b)) => b.to_string(),
        _ => String::new(),
    }
}

pub fn is_codex_payload(payload: &Value) -> bool {
    payload
        .as_object()
        .is_some_and(|o| o.get("turn_id").is_some_and(Value::is_string) && o.get("model").is_some_and(Value::is_string))
}

pub fn translate_cursor(cursor: &Value) -> Option<Value> {
    if !cursor.is_object() {
        return None;
    }
    let command = match cursor.get("command") {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Null) | None => String::new(),
        Some(other) => other.to_string(),
    };
    Some(json!({
        "tool_name": "Bash",
        "tool_input": { "command": command }
    }))
}

pub fn translate_antigravity(agy: &Value, default_cwd: &str) -> Value {
    static SKILLS_RE: OnceLock<Regex> = OnceLock::new();
    let skills_re = SKILLS_RE.get_or_init(|| {
        Regex::new(&format!(r"(?i)skills[\\/]({SWARM_SKILLS_PATTERN})[\\/]SKILL\.md$")).unwrap()
    });

    let event = agy
        .get("hookEventName")
        .and_then(Value::as_str)
        .unwrap_or("");
    let session = agy
        .get("conversationId")
        .and_then(Value::as_str)
        .unwrap_or("");
    let cwd = agy
        .get("cwd")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            agy.get("workspacePaths")
                .and_then(Value::as_array)
                .and_then(|a| a.first())
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
        })
        .unwrap_or(default_cwd);

    let mut out = Map::new();
    out.insert("session_id".into(), Value::String(session.to_string()));
    out.insert("hook_event_name".into(), Value::String(event.to_string()));
    out.insert("cwd".into(), Value::String(cwd.to_string()));

    if event == "Stop" {
        let active = agy
            .get("continuationActive")
            .and_then(Value::as_bool)
            == Some(true);
        out.insert("stop_hook_active".into(), Value::Bool(active));
    }

    if let Some(tc) = agy.get("toolCall").and_then(Value::as_object) {
        let name = tc.get("name").and_then(Value::as_str).unwrap_or("");
        let args = tc
            .get("args")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();

        if name == "run_command" {
            out.insert("tool_name".into(), Value::String("Bash".into()));
            let wait_ms = args
                .get("WaitMsBeforeAsync")
                .and_then(Value::as_f64)
                .unwrap_or(10000.0);
            let is_daemon = args.get("IsDaemon").and_then(Value::as_bool) == Some(true);
            let cmd = args
                .get("CommandLine")
                .and_then(Value::as_str)
                .unwrap_or("");
            out.insert(
                "tool_input".into(),
                json!({
                    "command": cmd,
                    "run_in_background": wait_ms <= 500.0 || is_daemon
                }),
            );
        } else if name == "read_file" {
            let path = args.get("Path").and_then(Value::as_str).unwrap_or("");
            if let Some(cap) = skills_re.captures(path) {
                out.insert("tool_name".into(), Value::String("Skill".into()));
                out.insert(
                    "tool_input".into(),
                    json!({ "skill": cap[1].to_ascii_lowercase() }),
                );
            } else {
                out.insert("tool_name".into(), Value::String("Read".into()));
                out.insert("tool_input".into(), json!({ "file_path": path }));
            }
        } else {
            out.insert("tool_name".into(), Value::String(name.to_string()));
            out.insert("tool_input".into(), Value::Object(args));
        }
    }

    Value::Object(out)
}
