use serde_json::Value;

use crate::expr::deep_eq;
use crate::json as js_json;

const SUPPORTED_KEYWORDS: &[&str] = &["type", "properties", "required", "items", "enum"];
const TYPES: &[&str] = &["string", "number", "integer", "boolean", "array", "object", "null"];
const MAX_VALUE_ERRORS: usize = 10;

fn type_name(v: &Value) -> &'static str {
    match v {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}

fn show(v: &Value) -> String {
    let s = js_json::to_string_js(v);
    if s.chars().count() > 60 {
        let truncated: String = s.chars().take(57).collect();
        format!("{truncated}…")
    } else {
        s
    }
}

/// Port of `validateSchemaShape(schema, path = "returns")` (`src/schema.mjs:17-71`).
pub fn validate_schema_shape(schema: &Value, path: &str) -> Vec<String> {
    let Some(obj) = schema.as_object() else {
        return vec![format!(
            "{path} must be an object — e.g. {{\"type\": \"object\", \"required\": [\"sites\"]}}"
        )];
    };
    let mut errs = Vec::new();
    for k in obj.keys() {
        if !SUPPORTED_KEYWORDS.contains(&k.as_str()) {
            errs.push(format!(
                "{path}: unknown keyword '{k}' — supported: {}",
                SUPPORTED_KEYWORDS.join(", ")
            ));
        }
    }
    if !obj.keys().any(|k| SUPPORTED_KEYWORDS.contains(&k.as_str())) {
        errs.push(format!(
            "{path}: the schema must constrain something — give it a type, e.g. {{\"type\": \"array\"}}"
        ));
    }
    if let Some(t) = obj.get("type") {
        match t.as_str() {
            None => errs.push(format!(
                "{path}: type must be a single type name string (got {})",
                js_json::to_string_js(t)
            )),
            Some(s) if !TYPES.contains(&s) => errs.push(format!(
                "{path}: type '{s}' is not supported — use one of: {}",
                TYPES.join(", ")
            )),
            _ => {}
        }
    }
    if let Some(props) = obj.get("properties") {
        if let Some(pmap) = props.as_object() {
            for (name, sub) in pmap {
                errs.extend(validate_schema_shape(sub, &format!("{path}.{name}")));
            }
        } else {
            errs.push(format!(
                "{path}: properties must be an object mapping field names to schemas"
            ));
        }
    }
    if let Some(req) = obj.get("required") {
        let valid_arr = req
            .as_array()
            .is_some_and(|arr| arr.iter().all(Value::is_string));
        if !valid_arr {
            errs.push(format!(
                "{path}: required must be an array of field names — e.g. \"required\": [\"file\", \"line\"]"
            ));
        } else if let Some(pmap) = obj.get("properties").and_then(Value::as_object) {
            for name in req.as_array().unwrap().iter().filter_map(Value::as_str) {
                if !pmap.contains_key(name) {
                    errs.push(format!(
                        "{path}: required field '{name}' is not declared in properties — add it or drop it from required"
                    ));
                }
            }
        }
    }
    if let Some(items) = obj.get("items") {
        if items.is_object() {
            errs.extend(validate_schema_shape(items, &format!("{path}[]")));
        } else {
            errs.push(format!(
                "{path}: items must be a single schema applied to every element (got {})",
                js_json::to_string_js(items)
            ));
        }
    }
    if let Some(en) = obj.get("enum") {
        if en.as_array().is_none_or(Vec::is_empty) {
            errs.push(format!(
                "{path}: enum must be a non-empty array of allowed values — e.g. \"enum\": [\"clean\", \"dirty\"]"
            ));
        }
    }
    errs
}

/// Port of `validateValue(value, schema, path = "output")` (`src/schema.mjs:87-96`).
pub fn validate_value(value: &Value, schema: &Value, path: &str) -> Vec<String> {
    let mut errs = Vec::new();
    check(value, schema, path, &mut errs);
    if errs.len() > MAX_VALUE_ERRORS {
        let extra = errs.len() - MAX_VALUE_ERRORS;
        errs.truncate(MAX_VALUE_ERRORS);
        errs.push(format!("…and {extra} more"));
    }
    errs
}

fn check(value: &Value, schema: &Value, path: &str, errs: &mut Vec<String>) {
    let Some(sobj) = schema.as_object() else {
        return;
    };
    if let Some(expected) = sobj.get("type").and_then(Value::as_str) {
        let t = type_name(value);
        let ok_type = if expected == "integer" {
            value
                .as_f64()
                .is_some_and(|f| f.is_finite() && f.fract() == 0.0)
        } else {
            t == expected
        };
        if !ok_type {
            let got = if value.is_null() {
                "null".to_string()
            } else if expected == "integer" && t == "number" {
                show(value)
            } else {
                format!("{t} ({})", show(value))
            };
            errs.push(format!("{path}: expected {expected}, got {got}"));
            return;
        }
    }
    if let Some(en) = sobj.get("enum").and_then(Value::as_array) {
        if !en.iter().any(|allowed| deep_eq(value, allowed)) {
            errs.push(format!(
                "{path}: must be one of {} — got {}",
                show(&Value::Array(en.clone())),
                show(value)
            ));
            return;
        }
    }
    if let Some(vobj) = value.as_object() {
        if let Some(req) = sobj.get("required").and_then(Value::as_array) {
            for name in req.iter().filter_map(Value::as_str) {
                if !vobj.contains_key(name) {
                    errs.push(format!("{path}: missing required field '{name}'"));
                }
            }
        }
        if let Some(props) = sobj.get("properties").and_then(Value::as_object) {
            for (name, sub) in props {
                if let Some(child) = vobj.get(name) {
                    check(child, sub, &format!("{path}.{name}"), errs);
                }
            }
        }
    }
    if let (Some(arr), Some(items)) = (value.as_array(), sobj.get("items").filter(|v| v.is_object())) {
        for (i, el) in arr.iter().enumerate() {
            check(el, items, &format!("{path}[{i}]"), errs);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn validates_schema_shape_and_values() {
        let bad = json!({ "type": "object", "additionalProperties": false });
        let errs = validate_schema_shape(&bad, "returns");
        assert!(errs.iter().any(|e| e.contains("unknown keyword 'additionalProperties'")));

        let good = json!({
            "type": "object",
            "required": ["n"],
            "properties": { "n": { "type": "integer" } }
        });
        assert!(validate_schema_shape(&good, "returns").is_empty());
        assert!(validate_value(&json!({ "n": 3 }), &good, "output").is_empty());
        assert_eq!(
            validate_value(&json!({ "n": 3.5 }), &good, "output"),
            vec!["output.n: expected integer, got 3.5"]
        );
    }
}

#[cfg(test)]
mod extra_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn validate_schema_shape_rejects_unsupported_type_and_empty_enum() {
        let bad_type = json!({ "type": "tuple" });
        assert!(!validate_schema_shape(&bad_type, "$").is_empty());

        let empty_enum = json!({ "type": "string", "enum": [] });
        assert!(!validate_schema_shape(&empty_enum, "$").is_empty());
    }

    #[test]
    fn validate_value_caps_error_flood_at_thirty() {
        let schema = json!({
            "type": "array",
            "items": { "type": "integer" }
        });
        let bad: Vec<serde_json::Value> = (0..50).map(|_| json!("nope")).collect();
        let errs = validate_value(&json!(bad), &schema, "$");
        assert!(errs.len() <= 31, "error list must cap at 30 + overflow; got {}", errs.len());
    }
}
