//! Wave 4 parity tests — Config, Governance, Roots, Expr, Schema, Native-Schema, Validated & Manifest.
//! Ported from `0.4.1:plugins/swarm/tests/{config*,governance*,roots-spelling,expr,schema,native-schema,validated,manifest-digest,manifest-distro,manifest-mcp-roster,manifest-host,manifest-top}.test.mjs`.

use serde_json::json;
use std::collections::{HashMap, HashSet};
use std::ffi::OsString;
use std::fs;
use std::path::Path;

use swarm::cli::config::run as run_config_cli;
use swarm::config::{validate_config, wsl_settings};
use swarm::expr::eval_bool;
use swarm::manifest::normalize::{NormalizeCtx, normalize_tasks};
use swarm::native_schema::{drop_null_optionals, strict_schema};
use swarm::roots::is_under_root;
use swarm::schema::{validate_schema_shape, validate_value};
use swarm::temp_dir::swarm_temp_dir;
use swarm::validated::{confirm_line, consume_token, issue_token};

#[test]
fn config_wsl_defaults_and_validation_rules() {
    let w = wsl_settings(&json!({ "wsl": { "distro": "ubuntu" } })).expect("wsl settings");
    assert_eq!(w.port, 7332, "default WSL port must be 7332");
    assert_eq!(w.clone_root, "~/code", "default WSL cloneRoot must be ~/code");

    // Relative allowedRoots refused
    let err = validate_config(
        &json!({ "providers": {}, "allowedRoots": ["relative/dir"] }),
        "config.json",
    )
    .unwrap_err();
    assert!(err.contains("allowedRoots") && err.contains("relative/dir"), "got: {err}");

    // swarm@* in plugins.off refused
    let err_p = validate_config(
        &json!({ "providers": {}, "allowedRoots": ["C:/code"], "plugins": { "off": ["swarm@andrewmaston1988-claude-plugins"] } }),
        "config.json",
    )
    .unwrap_err();
    assert!(
        err_p.contains("swarm@") || err_p.contains("SWARM_LEAF") || err_p.contains("swarm"),
        "got: {err_p}"
    );

    // Invalid reclaimDirs refused
    let err_r = validate_config(
        &json!({ "providers": {}, "allowedRoots": ["C:/code"], "reclaimDirs": ["a/b"] }),
        "config.json",
    )
    .unwrap_err();
    assert!(err_r.contains("reclaimDirs"), "got: {err_r}");
}

#[test]
fn config_init_preserves_sparse_claude_omission_and_refuses_broken_config_without_writing() {
    let tmp = swarm_temp_dir("parity-cfg-init-").unwrap();
    let plugin_root = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();

    // 1. Existing sparse config omitting providers.claude.enabled must NOT have claude.enabled overwritten to false
    let state1 = tmp.join("s1");
    fs::create_dir_all(&state1).unwrap();
    fs::write(
        state1.join("config.json"),
        r#"{ "allowedRoots": ["C:/code"], "providers": { "ollama": { "enabled": true } } }"#,
    )
    .unwrap();
    let rc = run_config_cli(&[OsString::from("config"), OsString::from("init")], plugin_root, &state1).unwrap();
    assert_eq!(rc, 0);
    let written: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(state1.join("config.json")).unwrap()).unwrap();
    assert_ne!(
        written["providers"]["claude"]["enabled"],
        json!(false),
        "config init must not disable Claude by writing false onto an existing sparse config"
    );
    assert_eq!(written["providers"]["ollama"]["enabled"], json!(true));

    // 2. Broken config (relative allowedRoots) must be refused leaving file byte-identical with no .bak
    let state2 = tmp.join("s2");
    fs::create_dir_all(&state2).unwrap();
    let broken = r#"{ "provider": { "enabled": true }, "allowedRoots": ["not/absolute"] }"#;
    fs::write(state2.join("config.json"), broken).unwrap();
    let res = run_config_cli(&[OsString::from("config"), OsString::from("init")], plugin_root, &state2);
    assert!(res.is_err(), "broken config must be refused by config init");
    assert_eq!(
        fs::read_to_string(state2.join("config.json")).unwrap(),
        broken,
        "refused config init must leave config.json byte-identical"
    );
    assert!(!state2.join("config.json.bak").exists(), "no .bak on refused migration");

    let _ = fs::remove_dir_all(&tmp);
}

#[test]
fn manifest_distro_checks_windows_paths_and_mcp_roster_in_wsl() {
    let tmp = swarm_temp_dir("parity-distro-").unwrap();
    let mut env = HashMap::new();
    env.insert("WSL_DISTRO_NAME".to_string(), "ubuntu".to_string());
    let cfg = json!({
        "allowedRoots": ["/home/u/code"],
        "providers": { "claude": { "enabled": true } }
    });
    let mut probed = HashSet::new();
    let mut errors = Vec::new();
    let mut warnings = Vec::new();
    let mut stdout = Vec::new();
    let child_plans = HashMap::new();
    let mut ctx = NormalizeCtx {
        cwd: &tmp,
        results_dir: &tmp,
        home: &tmp,
        cfg: &cfg,
        env: &env,
        default_timeout_ms: 60_000,
        cache: &[],
        headroom: None,
        catalog_fetched_at: None,
        child_plans: &child_plans,
        probed_guards: &mut probed,
        errors: &mut errors,
        warnings: &mut warnings,
        stdout_lines: &mut stdout,
    };

    let raw = vec![json!({
        "id": "a",
        "provider": "claude",
        "model": "sonnet",
        "prompt": r"Read C:\code\foo.rs",
        "allowedTools": "Read,mcp__claude_ai_Slack__post,mcp__plugin_superpowers__go,mcp__scout__search"
    })];
    let _ = normalize_tasks(&raw, &mut ctx, &|_| "task 'a'".to_string());

    assert!(
        warnings.iter().any(|w| w.contains("Windows drive path") && w.contains("wsl:ubuntu")),
        "expected Windows drive path warning in WSL; got: {warnings:?}"
    );
    assert!(
        warnings.iter().any(|w| w.contains("mcp__plugin_superpowers__go") && w.contains("plugin-provided")),
        "expected plugin MCP warning; got: {warnings:?}"
    );
    assert!(
        !warnings.iter().any(|w| w.contains("mcp__claude_ai_Slack__post"))
            && !errors.iter().any(|e| e.contains("mcp__claude_ai_Slack__post")),
        "mcp__claude_ai_* must be allowed silently"
    );
    assert!(
        errors.iter().any(|e| e.contains("mcp__scout__search") && e.contains("wsl:ubuntu") && e.contains("\"host\": \"windows\"")),
        "unknown user-scope MCP must be refused in WSL; got: {errors:?}"
    );

    let _ = fs::remove_dir_all(&tmp);
}

#[test]
fn roots_expr_schema_native_schema_and_validated_parity() {
    // Reverse cross-spelling & POSIX case sensitivity
    assert!(!is_under_root("C:/code/x", "/home/u/code"));
    assert_eq!(is_under_root("/home/u/Code", "/home/u/code"), cfg!(windows));

    // Expr short-circuit & error hint
    assert!(!eval_bool("false && unknown_var", &serde_json::Map::new()).unwrap());

    // Schema shape + value validation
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

    // Native strict_schema & drop_null_optionals
    let strict = strict_schema(&good_schema).unwrap();
    assert_eq!(strict["additionalProperties"], json!(false));
    let cleaned = drop_null_optionals(&json!({"name": "ok", "opt": null}), &good_schema);
    assert!(cleaned.get("opt").is_none());
    assert_eq!(cleaned["name"], json!("ok"));

    // Validated confirm_line without args omits --args, and second preview supersedes prior token
    let tmp = swarm_temp_dir("parity-val-").unwrap();
    let mpath = tmp.join("plan.json");
    fs::write(&mpath, r#"{"tasks":[]}"#).unwrap();
    let key = swarm::validated::validation_key(&[mpath.clone()], None).unwrap();
    let t1 = issue_token(&tmp, &key).unwrap();
    let t2 = issue_token(&tmp, &key).unwrap();
    assert_ne!(t1, t2);
    assert!(!confirm_line(&mpath.to_string_lossy(), None, &t2).contains("--args"));
    assert!(!consume_token(&tmp, &key, &t1), "superseded token must fail");
    assert!(consume_token(&tmp, &key, &t2), "latest token must succeed");
    let _ = fs::remove_dir_all(&tmp);
}
