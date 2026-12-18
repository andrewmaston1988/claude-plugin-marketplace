use serde_json::Value;

/// Port of `isCitationSchema(schema)` (`src/citations.mjs:22-30`).
pub fn is_citation_schema(schema: &Value) -> bool {
    let Some(obj) = schema.as_object() else {
        return false;
    };
    let Some(props) = obj.get("properties").and_then(Value::as_object) else {
        return false;
    };
    let Some(req) = obj.get("required").and_then(Value::as_array) else {
        return false;
    };
    let has_req = |k: &str| req.iter().any(|v| v.as_str() == Some(k));
    if !has_req("file") || !has_req("line") || !has_req("quote") {
        return false;
    }
    let prop_type = |k: &str| props.get(k).and_then(|p| p.get("type")).and_then(Value::as_str);
    prop_type("file") == Some("string")
        && matches!(prop_type("line"), Some("integer" | "number"))
        && prop_type("quote") == Some("string")
}

/// Port of `citationPaths(schema, path = "output")` (`src/citations.mjs:33-44`).
pub fn citation_paths(schema: &Value, path: &str) -> Vec<String> {
    let Some(obj) = schema.as_object() else {
        return Vec::new();
    };
    if is_citation_schema(schema) {
        return vec![path.to_string()];
    }
    let mut out = Vec::new();
    if let Some(props) = obj.get("properties").and_then(Value::as_object) {
        for (name, sub) in props {
            out.extend(citation_paths(sub, &format!("{path}.{name}")));
        }
    }
    if let Some(items) = obj.get("items").filter(|v| v.is_object()) {
        out.extend(citation_paths(items, &format!("{path}[]")));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn finds_nested_citation_paths_matching_js() {
        let schema = json!({
            "type": "object",
            "properties": {
                "findings": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "required": ["file", "line", "quote"],
                        "properties": {
                            "file": { "type": "string" },
                            "line": { "type": "integer" },
                            "quote": { "type": "string" }
                        }
                    }
                }
            }
        });
        assert_eq!(citation_paths(&schema, "output"), vec!["output.findings[]"]);
    }
}
