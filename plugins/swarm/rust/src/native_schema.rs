use serde_json::{Map, Value};

fn inferred_type(node: &Map<String, Value>) -> Option<&'static str> {
    if node.get("properties").is_some_and(Value::is_object) {
        Some("object")
    } else if node.get("items").is_some_and(Value::is_object) {
        Some("array")
    } else {
        None
    }
}

fn admits_null(node: &Map<String, Value>) -> bool {
    if node.get("type").and_then(Value::as_str) == Some("null") {
        return true;
    }
    if node
        .get("type")
        .and_then(Value::as_array)
        .is_some_and(|a| a.iter().any(|v| v.as_str() == Some("null")))
    {
        return true;
    }
    node.get("enum")
        .and_then(Value::as_array)
        .is_some_and(|a| a.iter().any(Value::is_null))
}

fn nullable(node: Value) -> Value {
    let Value::Object(map) = node else {
        return node;
    };
    if admits_null(&map) {
        return Value::Object(map);
    }
    let mut out = map.clone();
    if let Some(t) = map.get("type") {
        let next_t = match t {
            Value::Array(arr) => {
                let mut v = arr.clone();
                v.push(Value::String("null".into()));
                Value::Array(v)
            }
            other => Value::Array(vec![other.clone(), Value::String("null".into())]),
        };
        out.insert("type".into(), next_t);
    }
    if let Some(Value::Array(en)) = map.get("enum") {
        let mut v = en.clone();
        v.push(Value::Null);
        out.insert("enum".into(), Value::Array(v));
    }
    Value::Object(out)
}

fn convert(schema: &Value) -> Option<Value> {
    let Some(map) = schema.as_object() else {
        return Some(schema.clone());
    };
    let mut out = Map::new();
    let ty = map
        .get("type")
        .cloned()
        .or_else(|| inferred_type(map).map(|s| Value::String(s.into())));
    if let Some(ref t) = ty {
        out.insert("type".into(), t.clone());
    }
    if let Some(Value::Array(en)) = map.get("enum") {
        out.insert("enum".into(), Value::Array(en.clone()));
    }
    let props = map.get("properties").and_then(Value::as_object);
    let required: Vec<&str> = map
        .get("required")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    if required.iter().any(|name| props.is_none_or(|p| !p.contains_key(*name))) {
        return None;
    }
    if let Some(pmap) = props {
        let mut next_props = Map::new();
        for (name, sub) in pmap {
            let child = convert(sub)?;
            let is_req = required.contains(&name.as_str());
            next_props.insert(name.clone(), if is_req { child } else { nullable(child) });
        }
        out.insert("properties".into(), Value::Object(next_props));
    }
    if ty.as_ref().and_then(Value::as_str) == Some("object") {
        out.insert("additionalProperties".into(), Value::Bool(false));
        let keys: Vec<Value> = props
            .map(|p| p.keys().cloned().map(Value::String).collect())
            .unwrap_or_default();
        out.insert("required".into(), Value::Array(keys));
    }
    if let Some(items) = map.get("items").filter(|v| v.is_object()) {
        out.insert("items".into(), convert(items)?);
    }
    Some(Value::Object(out))
}

/// Port of `strictSchema(schema)` (`src/native-schema.mjs:66-69`).
pub fn strict_schema(schema: &Value) -> Option<Value> {
    let root = schema.is_object().then(|| convert(schema))??;
    (root.get("type").and_then(Value::as_str) == Some("object")).then_some(root)
}

/// Port of `dropNullOptionals(value, schema)` (`src/native-schema.mjs:75-89`).
pub fn drop_null_optionals(value: &Value, schema: &Value) -> Value {
    let Some(smap) = schema.as_object() else {
        return value.clone();
    };
    if let Some(arr) = value.as_array() {
        if let Some(items) = smap.get("items").filter(|v| v.is_object()) {
            return Value::Array(arr.iter().map(|el| drop_null_optionals(el, items)).collect());
        }
        return value.clone();
    }
    let Some(vmap) = value.as_object() else {
        return value.clone();
    };
    let required: Vec<&str> = smap
        .get("required")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    let props = smap.get("properties").and_then(Value::as_object);
    let mut out = Map::new();
    for (name, v) in vmap {
        let sub = props.and_then(|p| p.get(name));
        let sub_admits_null = sub.and_then(Value::as_object).is_some_and(admits_null);
        if v.is_null() && !required.contains(&name.as_str()) && !sub_admits_null {
            continue;
        }
        let next = match sub {
            Some(s) if s.is_object() => drop_null_optionals(v, s),
            _ => v.clone(),
        };
        out.insert(name.clone(), next);
    }
    Value::Object(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn strict_schema_closes_objects_and_makes_optionals_nullable() {
        let s = json!({
            "type": "object",
            "required": ["a"],
            "properties": {
                "a": { "type": "string" },
                "b": { "type": "integer" }
            }
        });
        let strict = strict_schema(&s).unwrap();
        assert_eq!(strict["additionalProperties"], json!(false));
        assert_eq!(strict["required"], json!(["a", "b"]));
        assert_eq!(strict["properties"]["b"]["type"], json!(["integer", "null"]));

        let cleaned = drop_null_optionals(&json!({ "a": "x", "b": null }), &s);
        assert_eq!(cleaned, json!({ "a": "x" }));
    }
}

#[cfg(test)]
mod extra_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn strict_schema_closes_nested_array_items_and_widens_optional_enums() {
        let schema = json!({
            "type": "object",
            "required": ["items"],
            "properties": {
                "items": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "required": ["id"],
                        "properties": {
                            "id": { "type": "string" },
                            "sev": { "type": "string", "enum": ["high", "low"] }
                        }
                    }
                }
            }
        });
        let strict = strict_schema(&schema).expect("strict schema");
        let item = &strict["properties"]["items"]["items"];
        assert_eq!(item["additionalProperties"], json!(false));
        let req = item["required"].as_array().unwrap();
        assert!(req.contains(&json!("sev")));
        let sev_enum = item["properties"]["sev"]["enum"].as_array().unwrap();
        assert!(sev_enum.contains(&Value::Null));
    }

    #[test]
    fn drop_null_optionals_preserves_required_null_and_drops_optional_null() {
        let schema = json!({
            "type": "object",
            "required": ["req"],
            "properties": {
                "req": { "type": ["string", "null"] },
                "opt": { "type": "string" }
            }
        });
        let cleaned = drop_null_optionals(&json!({"req": null, "opt": null}), &schema);
        assert!(cleaned.get("req").is_some());
        assert!(cleaned.get("opt").is_none());
    }
}
