use serde_json::{Map, Value};
use std::ffi::OsString;
use std::fs;
use std::path::Path;

use crate::cli::mcp::update_user_config;
use crate::config::{get_path, normalize_config_input, validate_config};
use crate::error::Error;
use crate::ui;

fn merge_missing_defaults(target: &mut Value, defaults: &Value) {
    let (Some(t_obj), Some(d_obj)) = (target.as_object_mut(), defaults.as_object()) else {
        return;
    };
    for (k, dv) in d_obj {
        match t_obj.get_mut(k) {
            None => {
                t_obj.insert(k.clone(), dv.clone());
            }
            Some(tv) if tv.is_object() && dv.is_object() => {
                merge_missing_defaults(tv, dv);
            }
            _ => {}
        }
    }
}

/// Native `swarm config init`.
/// Serialized under `config.json.lock`: fills missing shipped defaults, folds legacy
/// top-level keys into `providers` with a `config.json.bak` backup, and validates.
pub fn run(argv: &[OsString], plugin_root: &Path, state_dir: &Path) -> Result<i32, Error> {
    let sub = argv.get(1).and_then(|s| s.to_str());
    if sub != Some("init") {
        crate::cli::usage::print_usage();
        return Ok(1);
    }
    let default_path = plugin_root.join("config.default.json");
    let defaults: Value = fs::read_to_string(&default_path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_else(|| Value::Object(Map::new()));

    let mut existed = false;
    let mut legacy_migrated = false;
    let mut changed = false;

    let (cfg_path, _written) = update_user_config(state_dir, |cur| {
        let target_path = std::env::var_os("SWARM_CONFIG")
            .filter(|s| !s.is_empty())
            .map(std::path::PathBuf::from)
            .unwrap_or_else(|| state_dir.join("config.json"));
        existed = target_path.exists();
        let has_legacy = cur
            .as_object()
            .is_some_and(|m| m.contains_key("provider") || m.contains_key("codex"));
        let target_str = target_path.to_string_lossy().into_owned();
        let fmt_err = |e: String| {
            format!(
                "cannot {} {target_str}: {e}\nNothing was written.",
                if has_legacy { "migrate" } else { "write" }
            )
        };
        let mut next = normalize_config_input(&cur).map_err(&fmt_err)?;
        let claude_was_omitted = existed && get_path(&next, "providers.claude.enabled").is_none();
        merge_missing_defaults(&mut next, &defaults);
        if claude_was_omitted
            && let Some(claude) = next
                .get_mut("providers")
                .and_then(Value::as_object_mut)
                .and_then(|p| p.get_mut("claude"))
                .and_then(Value::as_object_mut)
        {
            claude.insert("enabled".to_string(), Value::Bool(true));
        }
        let validated = normalize_config_input(&next).map_err(&fmt_err)?;
        validate_config(&validated, &target_str).map_err(&fmt_err)?;
        changed = validated != cur;
        legacy_migrated = has_legacy && changed;
        if legacy_migrated {
            let bak = std::path::PathBuf::from(format!("{target_str}.bak"));
            crate::fsx::write_text_atomic(&bak, &crate::json::to_pretty_js(&cur))
                .map_err(|e| format!("write backup {}: {e}", bak.display()))?;
        }
        Ok(validated)
    })
    .map_err(|e| Error::with_code(e, 1))?;

    if !existed {
        ui::out(&format!("config: created {}", cfg_path.display()));
    } else if legacy_migrated {
        ui::out(&format!(
            "config: migrated legacy keys in {} (backup at {}.bak)",
            cfg_path.display(),
            cfg_path.display()
        ));
    } else if changed {
        ui::out(&format!("config: updated defaults in {}", cfg_path.display()));
    } else {
        ui::out(&format!("config: already up to date ({})", cfg_path.display()));
    }
    Ok(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::temp_dir::swarm_temp_dir;
    use serde_json::json;
    use std::ffi::OsString;
    use std::fs;
    use std::path::Path;

    #[test]
    fn config_init_preserves_sparse_claude_omission_and_refuses_broken_config_without_writing() {
        let tmp = swarm_temp_dir("cfg-init-").unwrap();
        let plugin_root = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();

        let state1 = tmp.join("s1");
        fs::create_dir_all(&state1).unwrap();
        fs::write(
            state1.join("config.json"),
            r#"{ "allowedRoots": ["C:/code"], "providers": { "ollama": { "enabled": true } } }"#,
        )
        .unwrap();
        let rc = run(&[OsString::from("config"), OsString::from("init")], plugin_root, &state1).unwrap();
        assert_eq!(rc, 0);
        let written: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(state1.join("config.json")).unwrap()).unwrap();
        assert_ne!(written["providers"]["claude"]["enabled"], json!(false));
        assert_eq!(written["providers"]["ollama"]["enabled"], json!(true));

        let state2 = tmp.join("s2");
        fs::create_dir_all(&state2).unwrap();
        let broken = r#"{ "provider": { "enabled": true }, "allowedRoots": ["not/absolute"] }"#;
        fs::write(state2.join("config.json"), broken).unwrap();
        let res = run(&[OsString::from("config"), OsString::from("init")], plugin_root, &state2);
        assert!(res.is_err());
        assert_eq!(fs::read_to_string(state2.join("config.json")).unwrap(), broken);
        assert!(!state2.join("config.json.bak").exists());

        let state3 = tmp.join("s3");
        fs::create_dir_all(&state3).unwrap();
        fs::write(state3.join("config.json"), "{}").unwrap();
        assert_eq!(run(&[OsString::from("config"), OsString::from("init")], plugin_root, &state3).unwrap(), 0);
        let w3: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(state3.join("config.json")).unwrap()).unwrap();
        assert_eq!(w3["providers"]["claude"]["enabled"], json!(true));

        let _ = fs::remove_dir_all(&tmp);
    }
}
