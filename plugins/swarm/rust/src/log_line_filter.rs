use serde_json::Value;

use crate::sha256::hex as sha256_hex;

const STUB: &str = "[stripped]";
const STUB_PREFIX: &str = "[stripped";

fn should_drop(line: &str) -> bool {
    if !line.contains("\"subtype\":\"thinking_tokens\"") {
        return false;
    }
    serde_json::from_str::<Value>(line).is_ok_and(|ev| {
        ev.get("type").and_then(Value::as_str) == Some("system")
            && ev.get("subtype").and_then(Value::as_str) == Some("thinking_tokens")
    })
}

fn decode_base64_len_and_hash(b64: &str) -> (usize, String) {
    let mut raw = Vec::with_capacity(b64.len() * 3 / 4);
    let mut acc: u32 = 0;
    let mut bits: u8 = 0;
    for b in b64.bytes() {
        let v = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            b'=' | b'\r' | b'\n' | b' ' | b'\t' => continue,
            _ => continue,
        };
        acc = (acc << 6) | (v as u32);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            raw.push(((acc >> bits) & 0xff) as u8);
        }
    }
    let hash = sha256_hex(&raw);
    (raw.len(), hash)
}

fn stub_data_url(value: &str) -> Option<String> {
    let rest = value.strip_prefix("data:")?;
    if !rest.starts_with("image/") {
        return None;
    }
    let (media, b64) = rest.split_once(";base64,")?;
    if b64.starts_with(STUB_PREFIX) {
        return None;
    }
    let (bytes, sha) = decode_base64_len_and_hash(b64);
    Some(format!("data:{media};base64,[stripped bytes={bytes} sha256={sha}]"))
}

fn strip_value(val: &mut Value, count: &mut usize) {
    match val {
        Value::String(s) => {
            if let Some(next) = stub_data_url(s) {
                *s = next;
                *count += 1;
            }
        }
        Value::Array(arr) => {
            for item in arr {
                strip_value(item, count);
            }
        }
        Value::Object(map) => {
            let is_image = map.get("type").and_then(Value::as_str) == Some("image");
            if is_image
                && let Some(src) = map.get_mut("source").and_then(Value::as_object_mut)
                && src.get("type").and_then(Value::as_str) == Some("base64")
                && let Some(data) = src.get("data").and_then(Value::as_str).map(str::to_string)
                && data != STUB
            {
                let (bytes, sha) = decode_base64_len_and_hash(&data);
                src.insert("data".to_string(), Value::String(STUB.to_string()));
                src.insert("bytes".to_string(), Value::from(bytes));
                src.insert("sha256".to_string(), Value::String(sha));
                *count += 1;
                return;
            }
            if is_image
                && let Some(file) = map.get_mut("file").and_then(Value::as_object_mut)
                && let Some(b64) = file.get("base64").and_then(Value::as_str).map(str::to_string)
                && b64 != STUB
            {
                let (bytes, sha) = decode_base64_len_and_hash(&b64);
                file.insert("base64".to_string(), Value::String(STUB.to_string()));
                file.insert("bytes".to_string(), Value::from(bytes));
                file.insert("sha256".to_string(), Value::String(sha));
                *count += 1;
                return;
            }
            let is_cmd_exec = map.get("type").and_then(Value::as_str) == Some("command_execution");
            for (k, v) in map.iter_mut() {
                if is_cmd_exec && k == "aggregated_output" {
                    continue;
                }
                strip_value(v, count);
            }
        }
        _ => {}
    }
}

/// Filter a single transcript line: returns `None` to drop (`thinking_tokens`),
/// or `Some(line)` with any embedded base64 images replaced by deterministic stubs.
pub fn filter_log_line(line: &str) -> Option<String> {
    if should_drop(line) {
        return None;
    }
    if !line.contains("\"type\":\"image\"") && !line.contains("data:image/") {
        return Some(line.to_string());
    }
    let Ok(mut parsed) = serde_json::from_str::<Value>(line) else {
        return Some(line.to_string());
    };
    let mut count = 0usize;
    strip_value(&mut parsed, &mut count);
    if count == 0 {
        return Some(line.to_string());
    }
    let eol = if line.ends_with("\r\n") {
        "\r\n"
    } else if line.ends_with('\n') {
        "\n"
    } else {
        ""
    };
    Some(format!("{}{eol}", crate::json::to_string_js(&parsed)))
}
