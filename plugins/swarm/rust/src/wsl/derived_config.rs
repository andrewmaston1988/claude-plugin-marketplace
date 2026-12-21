use serde_json::Value;
use std::collections::HashSet;
use std::fs;
use std::path::Path;

use crate::config::wsl_settings;
use crate::fsx;
use crate::wsl::paths::{rewrite_path_text, win_to_wsl};

pub fn expand_home(path: &str, home_dir: &str) -> String {
    if let Some(rest) = path.strip_prefix("~/") {
        format!("{}/{}", home_dir.trim_end_matches('/'), rest)
    } else {
        path.to_string()
    }
}

/// Port of `deriveConfig` (`src/wsl/derived-config.mjs:6-28`).
pub fn derive_config(win_cfg: &Value, home_dir: &str, mount_root: &str) -> Result<Value, String> {
    let settings = wsl_settings(win_cfg).ok_or_else(|| {
        r#"deriveConfig needs a wsl block — e.g. "wsl": {"distro": "my-distro"} in ~/.swarm/config.json"#
            .to_string()
    })?;
    let mut cfg = win_cfg.clone();
    let Some(obj) = cfg.as_object_mut() else {
        return Err("config must be a JSON object".to_string());
    };
    let mut overridden = HashSet::new();
    obj.insert(
        "treeRoot".to_string(),
        Value::String(expand_home(&settings.tree_root, home_dir)),
    );
    if let Some(ov) = settings.overrides.as_object() {
        for (k, v) in ov {
            overridden.insert(k.clone());
            obj.insert(k.clone(), v.clone());
        }
    }
    let translate = |s: &str| win_to_wsl(s, mount_root);
    if !overridden.contains("notifyCmd")
        && let Some(s) = obj.get("notifyCmd").and_then(Value::as_str).map(str::to_string)
    {
        obj.insert(
            "notifyCmd".to_string(),
            Value::String(rewrite_path_text(&s, translate, &[])),
        );
    }
    if !overridden.contains("claudePath")
        && let Some(s) = obj.get("claudePath").and_then(Value::as_str).map(str::to_string)
    {
        obj.insert("claudePath".to_string(), Value::String(translate(&s)));
    }
    if let Some(provs) = obj.get_mut("providers").and_then(Value::as_object_mut) {
        for prov in provs.values_mut() {
            if let Some(pobj) = prov.as_object_mut() {
                if let Some(s) = pobj.get("path").and_then(Value::as_str).map(str::to_string) {
                    pobj.insert("path".to_string(), Value::String(translate(&s)));
                }
                if let Some(cookie) = pobj
                    .get_mut("cloud")
                    .and_then(|c| c.get_mut("ollama"))
                    .and_then(Value::as_object_mut)
                    && let Some(s) = cookie
                        .get("cookiePath")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                {
                    cookie.insert("cookiePath".to_string(), Value::String(translate(&s)));
                }
            }
        }
    }
    if !overridden.contains("projects")
        && let Some(projects) = obj.get_mut("projects").and_then(Value::as_array_mut)
    {
        for proj in projects {
            if let Some(hooks) = proj.get_mut("hooks").and_then(Value::as_object_mut)
                && let Some(s) = hooks
                    .get("preToolUse")
                    .and_then(Value::as_str)
                    .map(str::to_string)
            {
                hooks.insert(
                    "preToolUse".to_string(),
                    Value::String(rewrite_path_text(&s, translate, &[])),
                );
            }
        }
    }
    obj.insert("wsl".to_string(), Value::Null);
    Ok(cfg)
}

/// Write derived config with private permissions (0700 parent, 0600 file on Unix).
pub fn write_derived_config(cfg: &Value, path: &Path) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("mkdir {}: {e}", parent.display()))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
        }
    }
    let body = crate::json::to_pretty_js(cfg);
    fsx::write_text_atomic(path, &body).map_err(|e| format!("write {}: {e}", path.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn derive_config_errors_without_wsl_block() {
        let res = derive_config(&json!({ "providers": {} }), "/home/u", "/mnt");
        assert!(res.is_err());
    }

    #[test]
    fn derive_config_preserves_urls_beside_drive_paths_in_notify_cmd() {
        let win = json!({
            "wsl": { "distro": "ubuntu", "cloneRoot": "~/code" },
            "notifyCmd": r#"curl https://hooks.example.com/abc && C:\tools\beep.exe"#,
            "providers": { "claude": { "enabled": true } }
        });
        let out = derive_config(&win, "/home/u", "/mnt").unwrap();
        let cmd = out["notifyCmd"].as_str().unwrap();
        assert!(cmd.contains("https://hooks.example.com/abc"), "URL mangled: {cmd}");
        assert!(cmd.contains("/mnt/c/tools/beep.exe"), "drive path not translated: {cmd}");
    }

    #[test]
    fn derive_config_applies_overrides_and_keeps_projects_verbatim() {
        let win = json!({
            "wsl": {
                "distro": "ubuntu",
                "cloneRoot": "~/code",
                "overrides": {
                    "notifyCmd": null,
                    "projects": [{ "name": "app", "hooks": { "preToolUse": "/usr/local/bin/guard" } }]
                }
            },
            "notifyCmd": "echo hi",
            "providers": { "claude": { "enabled": true } }
        });
        let snapshot = win.clone();
        let out = derive_config(&win, "/home/u", "/mnt").unwrap();
        assert!(out["notifyCmd"].is_null());
        assert_eq!(out["projects"][0]["hooks"]["preToolUse"], json!("/usr/local/bin/guard"));
        assert_eq!(win, snapshot, "derive_config must not mutate input");
    }
}
