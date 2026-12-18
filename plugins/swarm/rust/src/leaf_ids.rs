pub const DIGEST_ID: &str = "__digest";

pub const SENTINEL_MODELS: &[&str] = &["compute", "aggregate", "integrate", "manifest", "forEach"];

pub fn clone_id(parent: &str, index: usize) -> String {
    format!("{parent}[{index}]")
}

pub fn child_id(node: &str, child: &str) -> String {
    format!("{node}~{child}")
}

pub fn parse_clone_id(id: &str) -> Option<(&str, usize)> {
    let rest = id.strip_suffix(']')?;
    let open = rest.rfind('[')?;
    let idx: usize = rest[open + 1..].parse().ok()?;
    Some((&rest[..open], idx))
}

pub fn is_sentinel_model(model: &str) -> bool {
    SENTINEL_MODELS.contains(&model)
}
