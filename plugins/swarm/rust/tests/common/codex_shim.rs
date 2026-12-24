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
import { fileURLToPath } from "node:url";
const at = (n) => fileURLToPath(new URL(n, import.meta.url));
const args = process.argv.slice(2);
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

pub async fn run(dir: &Path, shim: &Path, tasks: &Value, io: &Io, force: bool, redo: &[String]) -> RunPlanSummary {
    static LOOKUP: fn(&Path) -> RepoLookup = |_| RepoLookup::None("not-a-repo");
    let gov = GovernanceIo { home: dir.join("home"), tree_roots: vec![], repo_lookup: &LOOKUP, retry_delay_ms: 0 };
    let root = dir.to_string_lossy().replace('\\', "/");
    let cfg = json!({
        "concurrency": 2,
        "valveFreeMemMb": 512,
        "retry": { "backoffMs": 0 },
        "allowedRoots": [root],
        "providers": { "codex": { "enabled": true, "path": shim.to_string_lossy(), "allowedRoots": [root] } }
    });
    let results_dir = dir.join("run");
    let claim = claim_engine(&results_dir, 15_000, "run").unwrap();
    let plan = json!({ "goal": "resume", "concurrency": 2, "tasks": tasks });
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
    let out = run_plan(&plan, &cfg, &opts).await.unwrap();
    release_engine(&claim);
    out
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
