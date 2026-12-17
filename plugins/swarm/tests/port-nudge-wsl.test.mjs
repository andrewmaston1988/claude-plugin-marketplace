// The WSL port nudge: a WSL run cannot be measured from Windows (its tree record names a
// service snapshot on the Linux side), so the nudge falls back to the branches this session
// named in a command. Every row below is the line it prints or the silence that protects it.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, notEqual, ok } from "node:assert/strict";
import * as fs from "node:fs";
import { join, dirname } from "node:path";
import { portMarkerPath, portReason, runPortNudge, touchedPath } from "../src/port-nudge.mjs";
import { writeWslRecord } from "../src/wsl-record.mjs";
import { portFixture, must } from "./helpers/port-fixture.mjs";

const SESSION = "sess-A";
const LINUX_REPO = "/home/ubuntu/.swarm-service/snapshots/x/0-repo";

const payload = (over = {}) => ({
  session_id: SESSION,
  cwd: process.cwd(),
  hook_event_name: "PostToolUse",
  tool_name: "Bash",
  tool_input: { command: "git commit -m port" },
  ...over,
});

const fire = (f, port, command = "git commit -m port") => runPortNudge({
  payload: payload({ cwd: port, tool_input: { command } }),
  env: {}, config: f.cfg, home: f.home, git: f.git, spawn: f.spawn, fs, budgetMs: 120_000,
});

const touch = (f, ...branches) => {
  const path = touchedPath(f.home, SESSION);
  fs.mkdirSync(dirname(path), { recursive: true });
  fs.writeFileSync(path, `${branches.join("\n")}\n`);
};

// A finished WSL run as Windows sees it: its tree record and summary name the service's
// Linux snapshot repo, so prune cannot measure the lane here.
function wslRun(f, name, leaves, { launcher = SESSION } = {}) {
  const dir = f.run(name, { launcher, leaves });
  const summaryPath = join(dir, "summary.json");
  const summary = JSON.parse(fs.readFileSync(summaryPath, "utf8"));
  summary.worktreesKept = summary.worktreesKept.map((wt) => ({ ...wt, repo: LINUX_REPO }));
  fs.writeFileSync(summaryPath, JSON.stringify(summary));
  for (const leaf of leaves) {
    const recPath = join(dir, "trees", `${leaf.id}.json`);
    const rec = JSON.parse(fs.readFileSync(recPath, "utf8"));
    rec.repo = LINUX_REPO;
    fs.writeFileSync(recPath, JSON.stringify(rec));
  }
  writeWslRecord(dir, { host: "wsl:ubuntu", pathMap: [] });
  return dir;
}

// A mirrored WSL run: the mirror preserves distro paths byte for byte, so the tree and
// repo paths the records carry do not exist on the requester.
function mirrorRun(f, name, leaves, { launcher = SESSION } = {}) {
  const dir = wslRun(f, name, leaves, { launcher });
  const repoRoot = `${LINUX_REPO}-mirror-${process.pid}`;
  const treeOf = (id) => `/home/ubuntu/.swarm/worktrees/mirror-${process.pid}/${name}/${id}`;
  const summaryPath = join(dir, "summary.json");
  const summary = JSON.parse(fs.readFileSync(summaryPath, "utf8"));
  summary.worktreesKept = summary.worktreesKept.map((wt) => ({ ...wt, path: treeOf(wt.name), repo: repoRoot }));
  fs.writeFileSync(summaryPath, JSON.stringify(summary));
  for (const leaf of leaves) {
    const recPath = join(dir, "trees", `${leaf.id}.json`);
    const rec = JSON.parse(fs.readFileSync(recPath, "utf8"));
    rec.path = treeOf(leaf.id);
    rec.repo = repoRoot;
    fs.writeFileSync(recPath, JSON.stringify(rec));
  }
  const manifestPath = join(dir, "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  manifest.cwd = repoRoot;
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  return dir;
}

const pruneCommandOf = (reason) => {
  const match = /`(cd [^`]*prune [^`]*)`/.exec(reason);
  ok(match, `no prune command in: ${reason}`);
  return match[1];
};

test("row 1: a touched WSL run gets one WSL line naming the Windows prune command", () => {
  const f = portFixture();
  const port = f.porting();
  try {
    const leaf = f.leaf("run-1", "leaf");
    const dir = wslRun(f, "run-1", [leaf]);
    touch(f, leaf.branch);

    const out = fire(f, port, `git cherry-pick ${leaf.sha}`);
    notEqual(out, "", "a touched WSL run must be nudged");
    const context = JSON.parse(out).hookSpecificOutput.additionalContext;
    ok(context.includes("`run-1`"), context);
    ok(/WSL/.test(context), `the line must name the WSL limitation: ${context}`);
    ok(context.includes("its 1 branch was named by this session"), `n = 1 must use the singular verb: ${context}`);
    ok(/confirm each lane landed/i.test(context), `the line must ask the operator to confirm each lane landed: ${context}`);
    ok(!/\b(?:was|were) taken\b/.test(context), `the line must not claim the branch was taken: ${context}`);

    const base = must(["rev-parse", "HEAD"], port);
    const windows = portReason({ dir, name: "run-1", rows: [{}], base, branch: "feat", portingTree: port, tasks: [] });
    const prune = pruneCommandOf(windows);
    ok(context.includes(prune), `WSL line must name the same prune command (${prune}): ${context}`);
    ok(context.includes("`feat`"), context);
    ok(context.includes(`\`${base.slice(0, 7)}\``), context);
    equal(fs.readFileSync(portMarkerPath(dir), "utf8"), SESSION);
  } finally { f.cleanup(); }
});

test("row 2: the same WSL run gets no second line in the same session", () => {
  const f = portFixture();
  const port = f.porting();
  try {
    const leaf = f.leaf("run-1", "leaf");
    const dir = wslRun(f, "run-1", [leaf]);
    touch(f, leaf.branch);

    notEqual(fire(f, port, `git cherry-pick ${leaf.sha}`), "", "precondition: the first port nudges");
    equal(fire(f, port, "git commit -m again"), "", "the same session must not be told twice");
    equal(fs.readFileSync(portMarkerPath(dir), "utf8"), SESSION);
  } finally { f.cleanup(); }
});

test("row 3: a WSL run whose lane branches were never named stays silent", () => {
  const f = portFixture();
  const port = f.porting();
  try {
    const leaf = f.leaf("run-1", "leaf");
    const dir = wslRun(f, "run-1", [leaf]);
    touch(f, "swarm/other-run/leaf");

    equal(fire(f, port, `git cherry-pick ${leaf.sha}`), "", "an untouched WSL run must stay silent");
    ok(!fs.existsSync(portMarkerPath(dir)), "a silent run must not be marked");
  } finally { f.cleanup(); }
});

test("row 4: a WSL run with a dirty row stays silent", () => {
  const f = portFixture();
  const port = f.porting();
  try {
    const leaf = f.leaf("run-1", "leaf");
    const dir = f.run("run-1", { launcher: SESSION, leaves: [leaf] });
    // A lane whose branch cannot be measured plus uncommitted work in its tree: the
    // unmeasurable row alone would match the WSL branch, the dirty row must not.
    const gone = "swarm/run-1/gone";
    const summaryPath = join(dir, "summary.json");
    const summary = JSON.parse(fs.readFileSync(summaryPath, "utf8"));
    for (const wt of summary.worktreesKept) { wt.branch = gone; wt.repo = f.repo; }
    fs.writeFileSync(summaryPath, JSON.stringify(summary));
    const recPath = join(dir, "trees", `${leaf.id}.json`);
    const rec = JSON.parse(fs.readFileSync(recPath, "utf8"));
    rec.branch = gone;
    rec.repo = f.repo;
    fs.writeFileSync(recPath, JSON.stringify(rec));
    writeWslRecord(dir, { host: "wsl:ubuntu", pathMap: [] });
    fs.writeFileSync(join(leaf.path, "scratch.txt"), "uncommitted\n");
    touch(f, gone);

    equal(fire(f, port, "git commit -m port"), "", "a dirty WSL row must keep the run silent");
    ok(!fs.existsSync(portMarkerPath(dir)), "a dirty run must not be marked");
  } finally { f.cleanup(); }
});

test("row 7: a WSL lane with an unmeasurable dirty count is admitted", () => {
  const f = portFixture();
  const port = f.porting();
  try {
    const leaf = f.leaf("run-1", "leaf");
    const dir = wslRun(f, "run-1", [leaf]);
    const absent = `${LINUX_REPO}-absent-${process.pid}`;
    const summaryPath = join(dir, "summary.json");
    const summary = JSON.parse(fs.readFileSync(summaryPath, "utf8"));
    summary.worktreesKept = summary.worktreesKept.map((wt) => ({ ...wt, repo: absent }));
    fs.writeFileSync(summaryPath, JSON.stringify(summary));
    const recPath = join(dir, "trees", `${leaf.id}.json`);
    const rec = JSON.parse(fs.readFileSync(recPath, "utf8"));
    rec.repo = absent;
    fs.writeFileSync(recPath, JSON.stringify(rec));
    const repo = summary.worktreesKept[0].repo;
    ok(!fs.existsSync(repo), `precondition: ${repo} must be absent so dirty is unmeasurable`);
    touch(f, leaf.branch);

    const out = fire(f, port, "git commit -m port");
    notEqual(out, "", "an unmeasurable dirty count must not keep the WSL run silent");
    const context = JSON.parse(out).hookSpecificOutput.additionalContext;
    ok(context.includes("`run-1`"), context);
    ok(/WSL/.test(context), context);
  } finally { f.cleanup(); }
});

test("row 6: a mirrored WSL run resolves its distro-path lanes from the records", () => {
  const f = portFixture();
  const port = f.porting();
  try {
    const leaf = f.leaf("run-1", "leaf");
    const dir = mirrorRun(f, "run-1", [leaf]);
    const summary = JSON.parse(fs.readFileSync(join(dir, "summary.json"), "utf8"));
    const wt = summary.worktreesKept[0];
    ok(!fs.existsSync(wt.path), `precondition: ${wt.path} must be absent on this host`);
    ok(!fs.existsSync(wt.repo), `precondition: ${wt.repo} must be absent on this host`);
    const out = fire(f, port, `git cherry-pick ${leaf.branch}`);
    notEqual(out, "", "a mirrored WSL run must be nudged");
    const context = JSON.parse(out).hookSpecificOutput.additionalContext;
    ok(context.includes("`run-1`"), context);
    equal(fs.readFileSync(portMarkerPath(dir), "utf8"), SESSION);
  } finally { f.cleanup(); }
});

test("row 8: a two-lane WSL run counts only the lane branches this session named", () => {
  const f = portFixture();
  const port = f.porting();
  try {
    const one = f.leaf("run-1", "one");
    const two = f.leaf("run-1", "two");
    wslRun(f, "run-1", [one, two]);
    touch(f, one.branch);

    const out = fire(f, port, `git cherry-pick ${one.sha}`);
    notEqual(out, "", "a WSL run with one named lane must be nudged");
    const context = JSON.parse(out).hookSpecificOutput.additionalContext;
    ok(context.includes("its 1 branch was named by this session"), `only one branch was named: ${context}`);
    ok(!context.includes("its 2 branches"), `the unnamed lane must not be counted: ${context}`);
  } finally { f.cleanup(); }
});

test("row 5: the WSL branch requires wsl.json; a Linux-repo run without it stays silent", () => {
  const f = portFixture();
  const port = f.porting();
  try {
    const leaf = f.leaf("run-1", "leaf");
    const dir = wslRun(f, "run-1", [leaf]);
    fs.rmSync(join(dir, "wsl.json"));
    touch(f, leaf.branch);

    equal(fire(f, port, `git cherry-pick ${leaf.sha}`), "", "only a run carrying wsl.json takes the WSL branch");
    ok(!fs.existsSync(portMarkerPath(dir)));
  } finally { f.cleanup(); }
});
