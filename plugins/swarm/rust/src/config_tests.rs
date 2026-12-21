use super::*;
use serde_json::json;
use std::fs;
use std::path::Path;

#[test]
fn config_wsl_defaults_and_validation_rules() {
    let w = wsl_settings(&json!({ "wsl": { "distro": "ubuntu" } })).expect("wsl settings");
    assert_eq!(w.port, 7332, "default WSL port must be 7332");
    assert_eq!(w.clone_root, "~/code", "default WSL cloneRoot must be ~/code");

    let err = validate_config(
        &json!({ "providers": {}, "allowedRoots": ["relative/dir"] }),
        "config.json",
    )
    .unwrap_err();
    assert!(err.contains("allowedRoots") && err.contains("relative/dir"), "got: {err}");

    let err_p = validate_config(
        &json!({ "providers": {}, "allowedRoots": ["C:/code"], "plugins": { "off": ["swarm@andrewmaston1988-claude-plugins"] } }),
        "config.json",
    )
    .unwrap_err();
    assert!(
        err_p.contains("swarm@") || err_p.contains("SWARM_LEAF") || err_p.contains("swarm"),
        "got: {err_p}"
    );

    let err_r = validate_config(
        &json!({ "providers": {}, "allowedRoots": ["C:/code"], "reclaimDirs": ["a/b"] }),
        "config.json",
    )
    .unwrap_err();
    assert!(err_r.contains("reclaimDirs"), "got: {err_r}");
}

#[test]
fn runs_key_and_shipped_package_invariants() {
    assert_eq!(runs_key_for("C:/code/repo"), "C--code-repo");
    assert_eq!(runs_key_for(r"C:\code\repo"), "C--code-repo");

    let plugin_root = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
    let codex_manifest: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(plugin_root.join(".codex-plugin/plugin.json")).unwrap())
            .unwrap();
    let pkg_json: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(plugin_root.join("package.json")).unwrap())
            .unwrap();
    assert_eq!(codex_manifest["name"], "swarm");
    assert_eq!(codex_manifest["version"], pkg_json["version"]);
    assert_eq!(codex_manifest["hooks"], "./hooks/hooks.json");
    assert_eq!(codex_manifest["skills"], "./skills/");
    assert!(!plugin_root.join("plugin.json").exists(), "no root plugin.json");
    assert!(!plugin_root.join(".codex-plugin/skills").exists());
}
