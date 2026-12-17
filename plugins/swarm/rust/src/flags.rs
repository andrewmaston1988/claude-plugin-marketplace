/// `--name value` flag reader, matching `src/flags.mjs`.
pub fn get_flag<'a>(name: &str, args: &'a [String]) -> Option<&'a str> {
    let flag = format!("--{name}");
    let idx = args.iter().position(|a| a == &flag)?;
    args.get(idx + 1).map(String::as_str)
}

/// Every value of a repeatable `--name value` flag, in order.
pub fn get_flags<'a>(name: &str, args: &'a [String]) -> Vec<&'a str> {
    let flag = format!("--{name}");
    let mut out = Vec::new();
    for (i, a) in args.iter().enumerate() {
        if a == &flag {
            if let Some(val) = args.get(i + 1) {
                out.push(val.as_str());
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn get_flag_and_get_flags_match_js() {
        let args: Vec<String> = ["--repo", "a", "--off", "x", "--repo", "b"]
            .into_iter()
            .map(String::from)
            .collect();
        assert_eq!(get_flag("off", &args), Some("x"));
        assert_eq!(get_flag("missing", &args), None);
        assert_eq!(get_flags("repo", &args), vec!["a", "b"]);
    }
}
