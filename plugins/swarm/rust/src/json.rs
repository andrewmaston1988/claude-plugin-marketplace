use serde_json::{Map, Number, Value};

/// Recursively sort object keys in lexicographical (UTF-16 / ASCII) order,
/// matching `canonicalize` in `src/manifest.mjs` and `canonical` in `src/task-key.mjs`.
pub fn canonicalize(v: &Value) -> Value {
    match v {
        Value::Array(arr) => Value::Array(arr.iter().map(canonicalize).collect()),
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let mut out = Map::with_capacity(map.len());
            for k in keys {
                out.insert(k.clone(), canonicalize(&map[k]));
            }
            Value::Object(out)
        }
        other => normalize_number(other),
    }
}

/// Normalize integral f64 values (e.g. `1.0`) to integer JSON numbers (`1`)
/// so emitted JSON matches V8 `JSON.stringify` byte-for-byte.
pub fn normalize_numbers(v: &Value) -> Value {
    match v {
        Value::Array(arr) => Value::Array(arr.iter().map(normalize_numbers).collect()),
        Value::Object(map) => {
            let mut out = Map::with_capacity(map.len());
            for (k, val) in map {
                out.insert(k.clone(), normalize_numbers(val));
            }
            Value::Object(out)
        }
        other => normalize_number(other),
    }
}

fn normalize_number(v: &Value) -> Value {
    let Value::Number(n) = v else {
        return v.clone();
    };
    if n.is_i64() || n.is_u64() {
        return v.clone();
    }
    if let Some(f) = n.as_f64() {
        if f.is_finite() && f.fract() == 0.0 {
            if f >= 0.0 && f <= (u64::MAX as f64) {
                return Value::Number(Number::from(f as u64));
            }
            if f >= (i64::MIN as f64) && f <= (i64::MAX as f64) {
                return Value::Number(Number::from(f as i64));
            }
        }
    }
    v.clone()
}

/// Compact V8-compatible JSON string (integral floats without `.0`).
pub fn to_string_js(v: &Value) -> String {
    serde_json::to_string(&normalize_numbers(v)).unwrap_or_else(|_| "null".to_string())
}

/// Canonical compact JSON string whose object keys are sorted by UTF-16 code units,
/// matching JavaScript's `Object.keys(v).sort()` (`src/manifest.mjs:75-81`).
pub fn to_canonical_json_js(v: &Value) -> String {
    fn write_canon(v: &Value, out: &mut String) {
        match v {
            Value::Array(items) => {
                out.push('[');
                for (i, item) in items.iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    write_canon(item, out);
                }
                out.push(']');
            }
            Value::Object(map) => {
                let mut keys: Vec<&String> = map.keys().collect();
                keys.sort_by(|a, b| crate::registry::cmp_utf16(a, b));
                out.push('{');
                for (i, k) in keys.iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    out.push_str(&serde_json::to_string(k).unwrap_or_default());
                    out.push(':');
                    write_canon(&map[*k], out);
                }
                out.push('}');
            }
            other => {
                out.push_str(&to_string_js(other));
            }
        }
    }
    let mut out = String::new();
    write_canon(v, &mut out);
    out
}

/// Two-space pretty V8-compatible JSON string with a trailing newline
/// (matches `src/results.mjs:109-112,155-165`).
pub fn to_pretty_js(v: &Value) -> String {
    let mut s = serde_json::to_string_pretty(&normalize_numbers(v))
        .unwrap_or_else(|_| "null".to_string());
    s.push('\n');
    s
}

/// Result-row elision rule (`src/results.mjs:91-107`): omit `output` when it is
/// byte-identical to `JSON.stringify(outputJson)`.
pub fn elide_duplicate_output(row: &Value) -> Value {
    let Value::Object(map) = row else {
        return row.clone();
    };
    let mut out = map.clone();
    if let (Some(Value::String(s)), Some(oj)) = (out.get("output"), out.get("outputJson")) {
        if !oj.is_null() && *s == to_string_js(oj) {
            out.remove("output");
        }
    }
    Value::Object(out)
}

/// Extract an exact JSON integer (including whole-number floats).
pub fn as_int(v: &Value) -> Option<i64> {
    if let Some(n) = v.as_i64() {
        return Some(n);
    }
    if let Some(n) = v.as_u64() {
        return i64::try_from(n).ok();
    }
    if let Some(f) = v.as_f64() {
        if f.is_finite() && f.fract() == 0.0 && f >= i64::MIN as f64 && f <= i64::MAX as f64 {
            return Some(f as i64);
        }
    }
    None
}

/// Extract a positive JSON integer (`>= 1`).
pub fn as_pos_int(v: &Value) -> Option<i64> {
    as_int(v).filter(|&n| n >= 1)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn integral_floats_emit_without_dot_zero() {
        let v = json!({ "a": 1.0, "b": 1.5, "c": -2.0 });
        assert_eq!(to_string_js(&v), r#"{"a":1,"b":1.5,"c":-2}"#);
    }

    #[test]
    fn canonicalize_sorts_nested_keys() {
        let v = json!({ "z": 1, "a": { "d": 2.0, "c": 3 } });
        assert_eq!(to_string_js(&canonicalize(&v)), r#"{"a":{"c":3,"d":2},"z":1}"#);
    }

    #[test]
    fn elide_duplicate_output_drops_only_exact_match() {
        let exact = json!({ "id": "t", "output": "{\"ok\":true}", "outputJson": { "ok": true } });
        let elided = elide_duplicate_output(&exact);
        assert!(elided.get("output").is_none());
        assert_eq!(elided["outputJson"], json!({ "ok": true }));

        let prose = json!({ "id": "t", "output": "extra prose", "outputJson": { "ok": true } });
        assert_eq!(elide_duplicate_output(&prose)["output"], json!("extra prose"));
    }

    #[test]
    fn pretty_has_two_spaces_and_trailing_newline() {
        let s = to_pretty_js(&json!({ "ok": true }));
        assert_eq!(s, "{\n  \"ok\": true\n}\n");
    }
}
