use std::path::Path;

pub fn is_windows_path(path: &str) -> bool {
    let bytes = path.as_bytes();
    bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'\\' || bytes[2] == b'/')
}

/// Cross-platform absoluteness check (POSIX `/`, Windows drive `X:\` or `X:/`, or native `Path::is_absolute`).
pub fn is_abs_or_win_drive(path: &str) -> bool {
    is_windows_path(path) || path.starts_with('/') || Path::new(path).is_absolute()
}

/// Normalize a path for containment/equality comparison, matching `src/roots.mjs:11-19`.
pub fn normalize_for_compare(path: &str) -> String {
    let win = is_windows_path(path);
    let resolved = if win {
        resolve_win32(path)
    } else if cfg!(windows) && !path.starts_with('/') {
        resolve_win32(path)
    } else {
        resolve_posix(path)
    };
    let sep = if win || (cfg!(windows) && !path.starts_with('/')) {
        '\\'
    } else {
        '/'
    };
    let mut out = collapse_seps(&resolved, sep);
    if out.len() > 1 && (out.ends_with('\\') || out.ends_with('/')) {
        // Keep drive roots like `c:\` intact; `resolve_win32` ensures `C:\` has len 3.
        if !(win && out.len() == 3 && out.as_bytes()[1] == b':') {
            out.pop();
        }
    }
    if win || cfg!(windows) {
        out.to_ascii_lowercase()
    } else {
        out
    }
}

/// True when `dir` is `root` or lives underneath it (path-boundary aware).
/// Normalizes WSL `/mnt/<drive>/...` paths to `<DRIVE>:\...` when comparing against a
/// Windows drive root (and vice versa) so governance judges a WSL mount by its Windows
/// logical path without widening `allowedRoots`.
pub fn is_under_root(dir: &str, root: &str) -> bool {
    let dir_cow: std::borrow::Cow<'_, str>;
    let root_cow: std::borrow::Cow<'_, str>;
    if is_windows_path(root) && !is_windows_path(dir) {
        let Some(win_dir) = crate::wsl::paths::wsl_to_win(dir, "/mnt") else {
            return false;
        };
        dir_cow = std::borrow::Cow::Owned(win_dir);
        root_cow = std::borrow::Cow::Borrowed(root);
    } else if is_windows_path(dir) && !is_windows_path(root) {
        let Some(win_root) = crate::wsl::paths::wsl_to_win(root, "/mnt") else {
            return false;
        };
        dir_cow = std::borrow::Cow::Borrowed(dir);
        root_cow = std::borrow::Cow::Owned(win_root);
    } else {
        dir_cow = std::borrow::Cow::Borrowed(dir);
        root_cow = std::borrow::Cow::Borrowed(root);
    }
    let dir = dir_cow.as_ref();
    let root = root_cow.as_ref();
    let win = is_windows_path(root);
    let d = normalize_for_compare(dir);
    let r = normalize_for_compare(root);
    let sep = if !win && root.starts_with('/') {
        '/'
    } else if win || cfg!(windows) {
        '\\'
    } else {
        '/'
    };
    if d == r {
        return true;
    }
    if r.ends_with(sep) {
        d.starts_with(&r)
    } else {
        d.starts_with(&r) && d.as_bytes().get(r.len()) == Some(&(sep as u8))
    }
}

fn collapse_seps(path: &str, sep: char) -> String {
    let mut out = String::with_capacity(path.len());
    let mut prev_sep = false;
    let unc = path.starts_with("\\\\") || path.starts_with("//");
    let rest = if unc {
        out.push(sep);
        out.push(sep);
        &path[2..]
    } else {
        path
    };
    for ch in rest.chars() {
        if ch == '/' || ch == '\\' {
            if !prev_sep {
                out.push(sep);
                prev_sep = true;
            }
        } else {
            out.push(ch);
            prev_sep = false;
        }
    }
    out
}

fn resolve_win32(path: &str) -> String {
    let (prefix, rest) = if is_windows_path(path) {
        (format!("{}:\\", &path[..1]), &path[3..])
    } else if path.starts_with("\\\\") || path.starts_with("//") {
        ("\\\\".to_string(), &path[2..])
    } else {
        let cwd = std::env::current_dir()
            .ok()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_default();
        if !cwd.is_empty() && !Path::new(path).is_absolute() {
            return resolve_win32(&format!("{cwd}\\{path}"));
        }
        (String::new(), path)
    };
    let parts = collapse_segments(rest);
    format!("{prefix}{}", parts.join("\\"))
}

fn resolve_posix(path: &str) -> String {
    let abs = if path.starts_with('/') {
        path.to_string()
    } else {
        let cwd = std::env::current_dir()
            .ok()
            .map(|p| p.to_string_lossy().replace('\\', "/"))
            .unwrap_or_else(|| "/".to_string());
        format!("{cwd}/{path}")
    };
    let parts = collapse_segments(&abs);
    format!("/{}", parts.join("/"))
}

fn collapse_segments(path: &str) -> Vec<&str> {
    let mut parts: Vec<&str> = Vec::new();
    for seg in path.split(['/', '\\']) {
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            s => parts.push(s),
        }
    }
    parts
}

/// Resolve `path` to a clean absolute path and normalize it for cross-platform key comparison.
pub fn compare_key(path: &Path) -> String {
    let abs = crate::paths::clean_absolute(path);
    normalize_for_compare(&abs.to_string_lossy())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_containment_is_case_and_sep_insensitive() {
        assert!(is_under_root("C:/Code/Repo/file.txt", r"c:\code\repo"));
        assert!(is_under_root(r"C:\code\repo", "C:/code/repo/"));
        assert!(!is_under_root(r"C:\code\repo-other", r"C:\code\repo"));
        assert!(!is_under_root("/home/user/repo", r"C:\code\repo"));
    }

    #[test]
    fn posix_root_boundary() {
        assert!(is_under_root("/a/b/c", "/a/b"));
        assert!(!is_under_root("/a/bc", "/a/b"));
        assert!(is_under_root("/a", "/"));
    }
}

#[cfg(test)]
mod extra_tests {
    use super::*;
    use crate::expr::eval_bool;
    use crate::native_schema::{drop_null_optionals, strict_schema};
    use crate::schema::{validate_schema_shape, validate_value};
    use crate::temp_dir::swarm_temp_dir;
    use crate::validated::{confirm_line, consume_token, issue_token, validation_key};
    use serde_json::json;
    use std::fs;

    #[test]
    fn roots_expr_schema_native_schema_and_validated() {
        assert!(!is_under_root("C:/code/x", "/home/u/code"));
        assert_eq!(is_under_root("/home/u/Code", "/home/u/code"), cfg!(windows));
        assert!(!eval_bool("false && unknown_var", &serde_json::Map::new()).unwrap());

        let bad_schema = json!({ "type": "object", "required": ["missing"], "properties": {} });
        assert!(!validate_schema_shape(&bad_schema, "$").is_empty());
        let good_schema = json!({
            "type": "object",
            "required": ["name"],
            "properties": {
                "name": { "type": "string" },
                "opt": { "type": "string" }
            }
        });
        assert!(validate_value(&json!({"name": "ok"}), &good_schema, "$").is_empty());
        assert!(!validate_value(&json!({"name": 123}), &good_schema, "$").is_empty());

        let strict = strict_schema(&good_schema).unwrap();
        assert_eq!(strict["additionalProperties"], json!(false));
        let cleaned = drop_null_optionals(&json!({"name": "ok", "opt": null}), &good_schema);
        assert!(cleaned.get("opt").is_none());
        assert_eq!(cleaned["name"], json!("ok"));

        let tmp = swarm_temp_dir("val-").unwrap();
        let mpath = tmp.join("plan.json");
        fs::write(&mpath, r#"{"tasks":[]}"#).unwrap();
        let key = validation_key(&[mpath.clone()], None).unwrap();
        let t1 = issue_token(&tmp, &key).unwrap();
        let t2 = issue_token(&tmp, &key).unwrap();
        assert_ne!(t1, t2);
        assert!(!confirm_line(&mpath.to_string_lossy(), None, &t2).contains("--args"));
        assert!(!consume_token(&tmp, &key, &t1));
        assert!(consume_token(&tmp, &key, &t2));
        let _ = fs::remove_dir_all(&tmp);
    }
}
