use flate2::Compression;
use flate2::write::GzEncoder;
use serde_json::json;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};
use std::sync::atomic::{AtomicUsize, Ordering};

static COUNTER: AtomicUsize = AtomicUsize::new(0);

fn plugin_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .to_path_buf()
}

struct Fixture {
    root: PathBuf,
    repo: PathBuf,
    state: PathBuf,
}

impl Fixture {
    fn new(prefix: &str, commit: bool) -> Self {
        let n = COUNTER.fetch_add(1, Ordering::Relaxed);
        let root = std::env::temp_dir().join(format!(
            "swarm-e2e-{prefix}-{}-{n}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&root);
        let repo = root.join("repo");
        let state = root.join("state");
        fs::create_dir_all(&repo).unwrap();
        fs::create_dir_all(&state).unwrap();
        let raw_root = fs::canonicalize(&root).unwrap();
        let root_str = raw_root.to_string_lossy();
        let root = PathBuf::from(root_str.strip_prefix(r"\\?\").unwrap_or(&root_str));
        let repo = root.join("repo");
        let state = root.join("state");

        Self::git(&repo, &["init", "-q"]);
        if commit {
            Self::git(&repo, &["config", "user.email", "test@example.com"]);
            Self::git(&repo, &["config", "user.name", "Test"]);
            fs::write(repo.join("README.md"), "hello\n").unwrap();
            Self::git(&repo, &["add", "."]);
            Self::git(&repo, &["commit", "-q", "-m", "init"]);
        }
        let repo_norm = repo.to_string_lossy().replace('\\', "/");
        fs::write(
            state.join("config.json"),
            serde_json::to_string(&json!({
                "allowedRoots": [repo_norm],
                "providers": { "claude": { "enabled": true }, "ollama": { "enabled": false } }
            }))
            .unwrap(),
        )
        .unwrap();
        Self { root, repo, state }
    }

    fn git(cwd: &Path, args: &[&str]) -> String {
        let out = Command::new("git")
            .args(args)
            .current_dir(cwd)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "git {:?}: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    fn run_cli(&self, args: &[&str]) -> Output {
        Command::new(env!("CARGO_BIN_EXE_swarm"))
            .arg("--plugin-root")
            .arg(plugin_root())
            .arg("--state-dir")
            .arg(&self.state)
            .args(args)
            .current_dir(&self.repo)
            .env("HOME", &self.root)
            .env("USERPROFILE", &self.root)
            .env("SWARM_CREDENTIALS", self.root.join("missing-credentials.json"))
            .env("SWARM_HOME", &self.state)
            .env("SWARM_IMPL_TRACE", "1")
            .output()
            .unwrap()
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

#[test]
fn list_and_run_preview_and_invalid_manifest_refusals() {
    let f = Fixture::new("list-preview", true);

    // Empty list
    let empty = f.run_cli(&["list"]);
    assert!(empty.status.success());
    assert!(String::from_utf8_lossy(&empty.stdout).contains("no saved manifests"));
    assert!(String::from_utf8_lossy(&empty.stderr).contains("swarm-impl: rust list"));

    // Populated list
    let mdir = f.repo.join(".swarm").join("manifests");
    fs::create_dir_all(&mdir).unwrap();
    fs::write(
        mdir.join("demo.json"),
        serde_json::to_string(&json!({
            "goal": "demo goal",
            "tasks": [{ "id": "t1", "compute": "1 + 1" }]
        }))
        .unwrap(),
    )
    .unwrap();
    let populated = f.run_cli(&["list"]);
    assert!(populated.status.success());
    let out = String::from_utf8_lossy(&populated.stdout);
    assert!(out.contains("demo") && out.contains("demo goal"));

    // Retired isolation key + dependency cycle refusal
    let bad = f.root.join("bad.json");
    fs::write(
        &bad,
        serde_json::to_string(&json!({
            "goal": "bad",
            "cwd": f.repo.to_string_lossy().replace('\\', "/"),
            "tasks": [
                { "id": "a", "compute": "true", "isolation": "worktree", "after": ["b"] },
                { "id": "b", "compute": "true", "after": ["a"] }
            ]
        }))
        .unwrap(),
    )
    .unwrap();
    let res = f.run_cli(&["run", bad.to_str().unwrap()]);
    assert!(!res.status.success());
    let err = String::from_utf8_lossy(&res.stderr);
    assert!(err.contains("isolation") && err.contains("cycle"));
}

#[test]
fn run_confirm_executes_compute_when_deps_and_ask_validates() {
    let f = Fixture::new("run-confirm", true);
    let manifest = f.root.join("plan.json");
    let results_dir = f.root.join("out-run");
    fs::write(
        &manifest,
        serde_json::to_string(&json!({
            "goal": "compute dag",
            "cwd": f.repo.to_string_lossy().replace('\\', "/"),
            "resultsDir": results_dir.to_string_lossy().replace('\\', "/"),
            "tasks": [
                { "id": "a", "compute": "true" },
                { "id": "b", "after": ["a"], "when": { "from": "a", "expr": "value == true" }, "compute": "true" },
                { "id": "c", "after": ["a"], "when": { "from": "a", "expr": "value == false" }, "compute": "true" }
            ]
        }))
        .unwrap(),
    )
    .unwrap();

    let prev = f.run_cli(&["run", manifest.to_str().unwrap()]);
    assert!(prev.status.success(), "{}", String::from_utf8_lossy(&prev.stderr));
    let prev_out = String::from_utf8_lossy(&prev.stdout);
    let token = prev_out
        .split("--confirm ")
        .nth(1)
        .and_then(|s| s.split_whitespace().next())
        .expect("confirm token")
        .to_string();

    let exec = f.run_cli(&["run", manifest.to_str().unwrap(), "--confirm", &token]);
    assert!(exec.status.success(), "{}", String::from_utf8_lossy(&exec.stderr));
    assert!(String::from_utf8_lossy(&exec.stderr).contains("swarm-impl: rust run:dispatch"));
    assert!(results_dir.join("summary.json").exists());

    // status + wait + report on the finished run
    let st = f.run_cli(&["status", results_dir.to_str().unwrap()]);
    assert!(st.status.success());
    let wt = f.run_cli(&["wait", results_dir.to_str().unwrap()]);
    assert!(wt.status.success());
    fs::write(results_dir.join("report.md"), "# Report\n\nAll good.\n").unwrap();
    let rpt = f.run_cli(&["report", results_dir.to_str().unwrap()]);
    assert!(rpt.status.success(), "{}", String::from_utf8_lossy(&rpt.stderr));
    assert!(results_dir.join("report.html").exists());

    // validate is retired
    let val = f.run_cli(&["validate", manifest.to_str().unwrap()]);
    assert!(!val.status.success());
    assert!(String::from_utf8_lossy(&val.stderr).contains("validate is gone"));
}

#[test]
fn operator_commands_models_cost_grade_perf_config_and_service_work_natively() {
    let f = Fixture::new("ops", true);

    for (args, trace) in [
        (&["cost"][..], "swarm-impl: rust cost"),
        (&["perf"][..], "swarm-impl: rust perf"),
        (&["config", "init"][..], "swarm-impl: rust config"),
        (&["usage"][..], "swarm-impl: rust usage"),
        (&["refresh-prices", "--dry-run"][..], "swarm-impl: rust refresh-prices"),
        (&["migrate-home"][..], "swarm-impl: rust migrate-home"),
    ] {
        let r = f.run_cli(args);
        assert!(
            r.status.success(),
            "cmd {:?} failed: {}",
            args,
            String::from_utf8_lossy(&r.stderr)
        );
        assert!(String::from_utf8_lossy(&r.stderr).contains(trace));
    }

    // service doctor refuses cleanly when no wsl block is configured
    let doc = f.run_cli(&["service", "doctor"]);
    assert_eq!(doc.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&doc.stderr).contains("needs a wsl block"));

    // service copy + agy-complete
    let src = f.root.join("fake-plugin");
    let copies = f.root.join("copies");
    fs::create_dir_all(src.join("bin")).unwrap();
    fs::write(src.join("package.json"), r#"{"version":"0.4.1"}"#).unwrap();
    fs::write(src.join("README.md"), "ok").unwrap();
    let cp = f.run_cli(&["service", "copy", src.to_str().unwrap(), copies.to_str().unwrap()]);
    assert!(cp.status.success(), "{}", String::from_utf8_lossy(&cp.stderr));
    let cp_out = String::from_utf8_lossy(&cp.stdout);
    let copy_dir = cp_out.split_whitespace().nth(1).unwrap();
    assert!(Path::new(copy_dir).join("README.md").exists());

    fs::create_dir_all(Path::new(copy_dir).join("bin")).unwrap();
    fs::write(Path::new(copy_dir).join(".swarm-agy-pending"), r#"{"complete":false}"#).unwrap();
    fs::write(Path::new(copy_dir).join("bin").join("swarm"), "#!/bin/sh\n").unwrap();
    let agy = f.run_cli(&["service", "agy-complete", copy_dir, "0.4.1+test"]);
    assert!(agy.status.success());
    assert!(String::from_utf8_lossy(&agy.stdout).contains("agy-complete: true"));
}

#[test]
fn compact_and_stop_and_prune_dry_run_work_natively() {
    let f = Fixture::new("mutate", true);
    let run_dir = f.root.join("run-1");
    let res_dir = run_dir.join("results");
    fs::create_dir_all(&res_dir).unwrap();
    let b64 = "A".repeat(2048);
    let line = format!(
        "{{\"type\":\"user\",\"content\":[{{\"type\":\"image\",\"source\":{{\"type\":\"base64\",\"media_type\":\"image/png\",\"data\":\"{b64}\"}}}}]}}\n"
    );
    fs::write(res_dir.join("t1.log"), &line).unwrap();
    let gz_path = res_dir.join("t2.log.gz");
    let mut enc = GzEncoder::new(fs::File::create(&gz_path).unwrap(), Compression::default());
    enc.write_all(line.as_bytes()).unwrap();
    enc.finish().unwrap();
    fs::write(res_dir.join("t1.ask.log"), &line).unwrap();
    fs::write(run_dir.join("run.log"), "{\"ev\":\"finish\",\"at\":\"2026-01-01T00:00:00Z\"}\n").unwrap();
    fs::write(
        run_dir.join("manifest.json"),
        serde_json::to_string(&json!({ "cwd": f.repo.to_string_lossy().replace('\\', "/") })).unwrap(),
    )
    .unwrap();

    // compact --dry-run does not mutate
    let dry = f.run_cli(&["compact", run_dir.to_str().unwrap(), "--dry-run"]);
    assert!(dry.status.success());
    assert!(fs::read_to_string(res_dir.join("t1.log")).unwrap().contains(&b64));

    // compact strips base64 from .log and .log.gz, skips .ask.log
    let cmp = f.run_cli(&["compact", run_dir.to_str().unwrap()]);
    assert!(cmp.status.success(), "{}", String::from_utf8_lossy(&cmp.stderr));
    assert!(!fs::read_to_string(res_dir.join("t1.log")).unwrap().contains(&b64));
    assert!(fs::read_to_string(res_dir.join("t1.ask.log")).unwrap().contains(&b64));

    // stop reports already-finished run cleanly
    let stp = f.run_cli(&["stop", run_dir.to_str().unwrap()]);
    assert!(stp.status.success());
    assert!(String::from_utf8_lossy(&stp.stdout).contains("already"));

    // prune --dry-run succeeds cleanly
    let prn = f.run_cli(&["prune", run_dir.to_str().unwrap(), "--dry-run"]);
    assert!(prn.status.success(), "{}", String::from_utf8_lossy(&prn.stderr));
}
