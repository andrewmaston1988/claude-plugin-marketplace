use serde_json::{Value, json};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

#[path = "common/codex_shim.rs"]
mod codex_shim;
mod common;

const STARTER: &str = include_str!("../../skills/swarm/template-starter.html");
const BOOK: &str = include_str!("../../skills/swarm/templates.md");

struct Home {
    repo: PathBuf,
    state: PathBuf,
}

impl Home {
    fn new() -> Self {
        // Windows may hand out a shortened temp folder (RUNNER~1); swarm compares full names.
        let root = common::Install::real_path(&swarm::temp_dir::swarm_temp_dir("template-cli-").unwrap());
        let home = Self { repo: root.join("repo"), state: root.join("state") };
        fs::create_dir_all(&home.repo).unwrap();
        fs::create_dir_all(home.state.join("manifests")).unwrap();
        assert!(Command::new("git").args(["init", "-q"]).current_dir(&home.repo).status().unwrap().success());
        home.config(json!(null));
        home
    }

    fn config(&self, wsl: Value) {
        let config = json!({
            "allowedRoots": [self.repo.to_string_lossy().replace('\\', "/")],
            "providers": { "claude": { "enabled": true }, "ollama": { "enabled": false } },
            "wsl": wsl,
        });
        fs::write(self.state.join("config.json"), config.to_string()).unwrap();
    }

    fn swarm(&self, args: &[&str], host_checked: bool) -> Output {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_swarm"));
        cmd.arg("--plugin-root")
            .arg(Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap())
            .arg("--state-dir")
            .arg(&self.state)
            .args(args)
            .current_dir(&self.repo)
            .env("SWARM_HOME", &self.state)
            .env_remove("SWARM_LEAF")
            .env_remove("SWARM_HOST_CHECKED");
        if host_checked {
            cmd.env("SWARM_HOST_CHECKED", "1");
        }
        cmd.output().unwrap()
    }

    fn author(&self) -> String {
        fs::write(self.repo.join("starter.html"), STARTER).unwrap();
        let out = self.swarm(&["template", "--author", "starter.html"], false);
        assert!(out.status.success(), "{}", text(&out));
        String::from_utf8(out.stdout).unwrap().trim().to_string()
    }
}

fn text(out: &Output) -> String {
    format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr))
}

fn manifest(name: &str) -> String {
    json!({
        "template": { "use": name, "reads": ["scan"] },
        "tasks": [{ "id": "scan", "provider": "claude", "model": "claude-sonnet-4-6", "prompt": "Look." }]
    })
    .to_string()
}

#[test]
fn the_command_prints_the_book_and_saves_the_starter_page() {
    let home = Home::new();
    assert_eq!(home.swarm(&["template"], false).stdout, BOOK.as_bytes());
    let name = home.author();
    assert!(name.starts_with("starter-"), "{name}");
    assert_eq!(fs::read_to_string(home.state.join("templates").join(format!("{name}.html"))).unwrap(), STARTER);
    let wrong = home.swarm(&["template", "--save", "starter.html"], false);
    assert!(!wrong.status.success() && text(&wrong).contains("--author"), "{}", text(&wrong));
}

#[test]
fn an_unknown_template_is_refused_before_anything_is_handed_to_ubuntu() {
    let home = Home::new();
    let name = home.author();
    home.config(json!({ "distro": "no-such-distro" }));
    fs::write(home.repo.join("plan.json"), manifest("gone-3f9a1c")).unwrap();
    for cmd in ["run", "validate"] {
        let out = home.swarm(&[cmd, "plan.json"], false);
        let said = text(&out);
        assert!(!out.status.success() && said.contains("gone-3f9a1c") && said.contains(&name), "{cmd}: {said}");
    }
}

#[test]
fn a_saved_template_passes_in_a_fence_and_by_name_and_shows_in_the_resolved_plan() {
    let home = Home::new();
    let name = home.author();
    fs::write(home.repo.join("fenced.json"), format!("```json\n{}\n```\n", manifest(&name))).unwrap();
    fs::write(home.state.join("manifests/saved.json"), manifest(&name)).unwrap();
    fs::write(home.state.join("manifests/broken.json"), manifest("gone-3f9a1c")).unwrap();
    for plan in ["fenced.json", "saved"] {
        let out = home.swarm(&["run", plan, "--resolved"], false);
        let said = text(&out);
        assert!(out.status.success() && said.contains(&format!("\"use\": \"{name}\"")), "{plan}: {said}");
    }
    let out = home.swarm(&["run", "broken"], false);
    assert!(!out.status.success() && text(&out).contains("gone-3f9a1c"), "{}", text(&out));
}

#[test]
fn an_engine_started_by_the_service_does_not_look_for_the_template() {
    let home = Home::new();
    fs::write(home.repo.join("plan.json"), manifest("only-on-windows-3f9a1c")).unwrap();
    let out = home.swarm(&["run", "plan.json"], true);
    assert!(out.status.success(), "{}", text(&out));
}

#[test]
fn adding_a_template_runs_no_finished_agent_again_and_is_kept_with_the_run() {
    let dir = swarm::temp_dir::swarm_temp_dir("template-run-").unwrap();
    let shim = codex_shim::write_shim(&dir, &json!({ "alpha": ["ok"] }));
    let repo = dir.join("repo");
    fs::create_dir_all(&repo).unwrap();
    assert!(Command::new("git").args(["init", "-q"]).current_dir(&repo).status().unwrap().success());
    let mut first = codex_shim::binary_run(&dir, &repo, &shim);
    let out = first.output().unwrap();
    assert!(out.status.success(), "{}", text(&out));
    assert_eq!(codex_shim::calls(&dir).len(), 1);

    fs::write(dir.join("page.html"), STARTER).unwrap();
    let name = swarm::template::author(&dir.join("home"), &dir.join("page.html")).unwrap();
    let template = json!({ "use": name, "reads": ["alpha"] });
    let mut again = codex_shim::binary_run(&dir, &repo, &shim);
    let mut plan: Value = serde_json::from_str(&fs::read_to_string(dir.join("plan.json")).unwrap()).unwrap();
    plan["template"] = template.clone();
    fs::write(dir.join("plan.json"), plan.to_string()).unwrap();
    let out = again.output().unwrap();
    assert!(out.status.success(), "{}", text(&out));
    assert_eq!(codex_shim::calls(&dir).len(), 1, "the finished agent ran again");
    let kept: Value = serde_json::from_str(&fs::read_to_string(dir.join("run/manifest.json")).unwrap()).unwrap();
    assert_eq!(kept["template"], template);
}

#[cfg(unix)]
#[tokio::test]
async fn the_service_marks_what_it_starts_as_checked_whatever_the_caller_sent() {
    use std::os::unix::fs::PermissionsExt;
    let root = swarm::temp_dir::swarm_temp_dir("template-service-").unwrap();
    let copy = root.join("copy");
    fs::create_dir_all(copy.join("bin")).unwrap();
    let engine = copy.join("bin/swarm");
    fs::write(&engine, "#!/bin/sh\necho \"checked=$SWARM_HOST_CHECKED\"\n").unwrap();
    fs::set_permissions(&engine, fs::Permissions::from_mode(0o755)).unwrap();
    let handler = swarm::wsl::exec::make_default_exec_handler(copy, root.join("state"), None, None);
    let (emit, mut frames) = tokio::sync::mpsc::unbounded_channel();
    let (_abort, abort_rx) = tokio::sync::oneshot::channel();
    let req = json!({ "cmd": "validate", "argv": [], "env": { "SWARM_HOST_CHECKED": "0" } });
    assert_eq!(handler(req, emit, abort_rx).await, 0);
    let mut said = String::new();
    while let Some(frame) = frames.recv().await {
        said.push_str(&serde_json::to_string(&frame).unwrap());
    }
    assert!(said.contains("checked=1"), "{said}");
}
