//! A stand-in codex provider that records every dispatch, and a one-call way to run a plan on it.
#![allow(dead_code)]
use serde_json::{Value, json};
use std::fs;
use std::path::{Path, PathBuf};

use swarm::git::RepoLookup;
use swarm::governance::GovernanceIo;
use swarm::io::Io;
use swarm::results::lock::{claim_engine, release_engine};
use swarm::scheduler::{RunPlanOptions, RunPlanSummary, run_plan};

const SHIM: &str = r#"
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
const at = (n) => fileURLToPath(new URL(n, import.meta.url));
const args = process.argv.slice(2);
// The usage meter, not a dispatch: `usage.json` holds the percent to report, and without it the read fails.
if (args[0] === "app-server") {
  if (!existsSync(at("usage.json"))) process.exit(1);
  const usedPercent = JSON.parse(readFileSync(at("usage.json"), "utf8"));
  const limits = { rateLimitsByLimitId: { codex: { limitId: "codex", primary: { usedPercent, windowDurationMins: 300 } } } };
  for await (const line of createInterface({ input: process.stdin })) {
    const { id } = JSON.parse(line);
    if (id) console.log(JSON.stringify({ jsonrpc: "2.0", id, result: id === 2 ? limits : {} }));
    if (id === 3) break;
  }
  process.exit(0);
}
const beta = args.some((a) => a.includes("BETA"));
const env = {
  corr: process.env.CORRELATION_ID ?? null,
  guard: process.env.SWARM_LEAF_GUARD ?? null,
  project: process.env.SWARM_LEAF_GUARD_PROJECT ?? null,
  gitDir: process.env.GIT_DIR ?? null,
};
appendFileSync(at("calls.jsonl"), JSON.stringify({ beta, args, cwd: process.cwd(), sawLeftover: existsSync("left.txt"), env }) + "\n");
const nth = readFileSync(at("calls.jsonl"), "utf8").trim().split("\n").filter((l) => JSON.parse(l).beta === beta).length;
const say = (o) => console.log(JSON.stringify(o));
const resumed = args.includes("resume") ? args[args.indexOf("resume") + 1] : null;
const act = JSON.parse(readFileSync(at("script.json"), "utf8"))[beta ? "beta" : "alpha"]?.[nth - 1] ?? "ok";
const answer = act === "big" ? "x".repeat(10000) : act.startsWith("answer:") ? act.slice(7) : "worked";
say({ type: "thread.started", thread_id: resumed ?? `${beta ? "b" : "a"}-${nth}` });
say({ type: "item.started", item: { id: "c1", type: "command_execution", command: "ls" } });
say({ type: "item.completed", item: { id: "m1", type: "agent_message", text: answer } });
const done = () => { say({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }); process.exit(0); };
const fail = (message) => { say({ type: "turn.failed", error: { code: "shim_failure", message } }); process.exitCode = 1; };
// `read:<file>#<from>,<to>` reports a completed read the coverage parser can credit;
// `read-fail:` does the same and then dies, leaving an uncommitted session to resume.
if (act.startsWith("read:") || act.startsWith("read-fail:")) {
  const [file, range] = act.slice(act.indexOf(":") + 1).split('#');
  const [a, b] = (range || "1,2000").split(",").map(Number);
  const text = readFileSync(file, "utf8").split("\n").slice(a - 1, b).join("\n");
  say({ type: "item.completed", item: { id: "r1", type: "command_execution", command: `sed -n ${a},${b}p ${file}`, exit_code: 0, aggregated_output: text } });
}
if (act.startsWith("leave")) {
  writeFileSync("left.txt", "work");
  if (act === "leave-committed") {
    execFileSync("git", ["add", "left.txt"]);
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "work"]);
  }
}
if (act === "fail" || act === "leave-fail" || act.startsWith("read-fail:")) fail("died after a turn");
else if (act === "rate") fail("429 too many requests");
else if (act === "quota") fail("usage limit reached");
else if (act.startsWith("quota:")) fail(act.slice(6));
else if (act.startsWith("slow:")) setTimeout(done, Number(act.slice(5)));
else if (act.startsWith("slowrate:")) setTimeout(() => { say({ type: "turn.started", usage: { input_tokens: 1, output_tokens: 1 } }); fail("429 too many requests"); }, Number(act.slice(9)));
else if (act === "hang") setTimeout(() => process.exit(1), 20000); // bounded: a broken resume must fail its test, not stall it
else if (act === "wait") setInterval(() => { if (existsSync(at("release"))) done(); }, 50);
else done();
"#;

/// `script` lists what each successive launch of a leaf does; past its end a launch succeeds.
pub fn write_shim(dir: &Path, script: &Value) -> PathBuf {
    let js = dir.join("shim.mjs");
    fs::write(&js, SHIM).unwrap();
    fs::write(dir.join("script.json"), script.to_string()).unwrap();
    #[cfg(windows)]
    {
        let p = dir.join("shim.cmd");
        fs::write(&p, format!("@ECHO off\r\nnode \"{}\" %*\r\n", js.display())).unwrap();
        p
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let p = dir.join("shim.sh");
        fs::write(&p, format!("#!/bin/sh\nexec node \"{}\" \"$@\"\n", js.display())).unwrap();
        fs::set_permissions(&p, fs::Permissions::from_mode(0o755)).unwrap();
        p
    }
}

pub fn rows(path: &Path) -> Vec<Value> {
    fs::read_to_string(path)
        .unwrap_or_default()
        .lines()
        .filter_map(|l| serde_json::from_str(l).ok())
        .collect()
}

/// The session each BETA dispatch asked the provider to resume, in launch order.
pub fn beta_resumes(dir: &Path) -> Vec<Option<String>> {
    rows(&dir.join("calls.jsonl"))
        .iter()
        .filter(|c| c["beta"] == true)
        .map(|c| {
            let args: Vec<&str> = c["args"].as_array().unwrap().iter().filter_map(Value::as_str).collect();
            args.iter().position(|a| *a == "resume").map(|i| args[i + 1].to_string())
        })
        .collect()
}

/// Merge `extra` over the harness config, one level deep, so a test changes only what it needs.
pub fn merged_config(dir: &Path, shim: &Path, extra: &Value) -> Value {
    let root = dir.to_string_lossy().replace('\\', "/");
    let mut cfg = json!({
        "concurrency": 2,
        "valveFreeMemMb": 512,
        "retry": { "backoffMs": 0 },
        "allowedRoots": [root],
        "providers": { "codex": { "enabled": true, "path": shim.to_string_lossy(), "allowedRoots": [root] } }
    });
    if let Some(over) = extra.as_object() {
        let base = cfg.as_object_mut().unwrap();
        for (k, v) in over {
            match (base.get_mut(k), v) {
                (Some(Value::Object(dst)), Value::Object(src)) => {
                    for (sk, sv) in src {
                        dst.insert(sk.clone(), sv.clone());
                    }
                }
                _ => {
                    base.insert(k.clone(), v.clone());
                }
            }
        }
    }
    cfg
}

/// Run a plan, letting the test merge config; the result says whether the run was refused.
pub async fn run_cfg(
    dir: &Path,
    shim: &Path,
    tasks: &Value,
    io: &Io,
    force: bool,
    redo: &[String],
    extra: &Value,
) -> Result<RunPlanSummary, String> {
    static LOOKUP: fn(&Path) -> RepoLookup = |_| RepoLookup::None("not-a-repo");
    let gov = GovernanceIo { home: dir.join("home"), tree_roots: vec![], repo_lookup: &LOOKUP, retry_delay_ms: 0 };
    let cfg = merged_config(dir, shim, extra);
    let results_dir = dir.join("run");
    let claim = claim_engine(&results_dir, 15_000, "run").unwrap();
    let plan = json!({ "goal": "resume", "concurrency": cfg["concurrency"], "tasks": tasks });
    let opts = RunPlanOptions {
        plugin_root: dir,
        results_dir: &results_dir,
        dispatch_cwd: dir,
        force,
        redo,
        skip_reclaim: true,
        io,
        governance_io: &gov,
    };
    swarm::results::log::clear_stop(&results_dir);
    let out = run_plan(&plan, &cfg, &opts).await;
    release_engine(&claim);
    out
}

pub async fn run(dir: &Path, shim: &Path, tasks: &Value, io: &Io, force: bool, redo: &[String]) -> RunPlanSummary {
    run_cfg(dir, shim, tasks, io, force, redo, &json!({})).await.unwrap()
}

/// The rows of one event in `run.log`.
pub fn log_events(dir: &Path, event: &str) -> Vec<Value> {
    let text = fs::read_to_string(dir.join("run").join("run.log")).unwrap_or_default();
    text.lines()
        .filter_map(|l| serde_json::from_str::<Value>(l).ok())
        .filter(|r| r["event"] == event)
        .collect()
}

pub fn leaf(dir: &Path, id: &str, prompt: &str) -> Value {
    json!({ "id": id, "cwd": dir.to_string_lossy().replace('\\', "/"), "prompt": prompt, "provider": "codex", "model": "gpt-6-luna" })
}

pub fn sid(s: &str) -> Option<String> {
    Some(s.to_string())
}

/// Every dispatch the provider received, in launch order.
pub fn calls(dir: &Path) -> Vec<Value> {
    rows(&dir.join("calls.jsonl"))
}

pub fn task_row<'a>(summary: &'a Value, id: &str) -> &'a Value {
    summary["tasks"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["id"] == id)
        .unwrap_or_else(|| panic!("no summary row for {id}"))
}

pub fn call_with_prompt(dir: &Path, needle: &str) -> Value {
    calls(dir)
        .into_iter()
        .find(|c| {
            c["args"]
                .as_array()
                .is_some_and(|a| a.iter().any(|s| s.as_str().is_some_and(|s| s.contains(needle))))
        })
        .unwrap_or_else(|| panic!("no dispatch carried {needle}"))
}

pub fn git(dir: &Path, args: &[&str]) {
    let out = std::process::Command::new("git").args(args).current_dir(dir).output().unwrap();
    assert!(
        out.status.success(),
        "git {:?}: {}",
        args,
        String::from_utf8_lossy(&out.stderr)
    );
}

/// A git repo with one commit, for leaves that share a worktree.
pub fn repo_with_commit(dir: &Path) -> PathBuf {
    let repo = dir.join("repo");
    fs::create_dir_all(&repo).unwrap();
    git(&repo, &["init", "-q"]);
    git(&repo, &["config", "user.email", "t@t.local"]);
    git(&repo, &["config", "user.name", "T"]);
    fs::write(repo.join("README.md"), "hello\n").unwrap();
    git(&repo, &["add", "."]);
    git(&repo, &["commit", "-q", "-m", "init"]);
    repo
}

pub fn dispatched_text(dir: &Path) -> String {
    calls(dir)
        .iter()
        .flat_map(|c| c["args"].as_array().cloned().unwrap_or_default())
        .filter_map(|a| a.as_str().map(str::to_string))
        .collect::<Vec<_>>()
        .join("\n")
}
