import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runsKeyFor } from "../src/config.mjs";
import { runEntry, snapshotState, writeFile } from "./helpers/hook-entry.mjs";

const eq = assert.equal;
const de = assert.deepEqual;

function makeGitRepo() {
  const dir = mkdtempSync(join(tmpdir(), "swarm-parity-b-repo-"));
  execFileSync("git", ["init", "-q"], { cwd: dir, windowsHide: true });
  return dir;
}

function norm(text, stateDir) {
  const fwd = stateDir.replace(/\\/g, "/");
  const jsonEsc = JSON.stringify(stateDir).slice(1, -1);
  return text
    .split(jsonEsc).join("<STATE>")
    .split(stateDir).join("<STATE>")
    .split(fwd).join("<STATE>");
}

function normState(state, stateDir) {
  const out = {};
  for (const [k, v] of Object.entries(state)) out[k] = norm(v, stateDir);
  return out;
}

function runPair(spec, setup) {
  const nodeState = mkdtempSync(join(tmpdir(), "swarm-pb-node-"));
  const rustState = mkdtempSync(join(tmpdir(), "swarm-pb-rust-"));
  try {
    setup?.(nodeState);
    setup?.(rustState);
    const node = runEntry("node", { ...spec, stateDir: nodeState });
    const rust = runEntry("rust", { ...spec, stateDir: rustState });
    return {
      node: { ...node, stdout: norm(node.stdout, nodeState), state: normState(snapshotState(nodeState), nodeState) },
      rust: { ...rust, stdout: norm(rust.stdout, rustState), state: normState(snapshotState(rustState), rustState) },
    };
  } finally {
    rmSync(nodeState, { recursive: true, force: true });
    rmSync(rustState, { recursive: true, force: true });
  }
}

function assertParity(name, spec, setup = null) {
  const { node, rust } = runPair(spec, setup);
  eq(rust.status, node.status, `${name}: exit code mismatch (rust=${rust.status} node=${node.status})`);
  eq(rust.stdout, node.stdout, `${name}: stdout mismatch`);
  de(rust.state, node.state, `${name}: state mismatch`);
  return { node, rust };
}

function seedKeptRun(stateDir, {
  root = "output",
  repo,
  run = "run-1",
  launcher = "sess-1",
  finished = "2026-12-17T10:00:00.000Z",
  live = false,
  withTree = true,
  withResult = true,
  nudgedBy = null,
  waived = false,
}) {
  const enc = runsKeyFor(repo);
  const runRel = `${root}/${enc}/${run}`;
  const treeRel = `.worktrees/${enc}/${run}/leaf-a`;
  const treeAbs = join(stateDir, treeRel);
  if (withTree) {
    mkdirSync(treeAbs, { recursive: true });
    writeFile(stateDir, `${treeRel}/.git`, "gitdir: /dev/null\n");
  }
  if (withResult) {
    writeFile(stateDir, `${runRel}/results/leaf-a.json`, JSON.stringify({ id: "leaf-a", ok: true }));
  }
  if (live) {
    writeFile(stateDir, `${runRel}/heartbeat`, String(Date.now()));
  } else {
    writeFile(
      stateDir,
      `${runRel}/summary.json`,
      JSON.stringify({
        finished,
        worktreesKept: withTree ? [{ id: "leaf-a", path: treeAbs }] : [],
      }),
    );
  }
  const runStart = { event: "run-start", ts: "2026-12-17T09:50:00.000Z", repo, launcher };
  writeFile(stateDir, `${runRel}/run.log`, `${JSON.stringify(runStart)}\n`);
  if (nudgedBy) writeFile(stateDir, `${runRel}/prune-nudged`, nudgedBy);
  if (waived) writeFile(stateDir, `${runRel}/grade-waiver.json`, JSON.stringify({ reason: "smoke" }));
}

test("parity: prune-nudge (output/, legacy runs/, other sessions, live skip, flags, Stop, agy)", () => {
  const repo = makeGitRepo();
  try {
    const baseSpec = {
      target: "hooks/prune-nudge.mjs",
      event: "UserPromptSubmit",
      cwd: repo,
      stdin: JSON.stringify({ cwd: repo, session_id: "sess-1", hook_event_name: "UserPromptSubmit" }),
    };

    const { rust } = assertParity("finished-output-run", baseSpec, (s) => {
      seedKeptRun(s, { repo, root: "output", run: "run-1", launcher: "sess-1" });
    });
    assert.match(rust.stdout, /worktree/i);

    assertParity("legacy-runs-root", baseSpec, (s) => {
      seedKeptRun(s, { repo, root: "runs", run: "run-legacy", launcher: "sess-1" });
    });

    const { rust: otherRes } = assertParity("other-session-count", baseSpec, (s) => {
      seedKeptRun(s, { repo, run: "run-mine", launcher: "sess-1" });
      seedKeptRun(s, { repo, run: "run-other", launcher: "sess-2" });
    });
    assert.match(otherRes.stdout, /other/i);

    assertParity("already-nudged-silent", baseSpec, (s) => {
      seedKeptRun(s, { repo, run: "run-1", launcher: "sess-1", nudgedBy: "sess-1" });
    });

    assertParity("live-run-skipped", baseSpec, (s) => {
      seedKeptRun(s, { repo, run: "run-live", launcher: "sess-1", live: true });
    });

    assertParity("config-disabled", baseSpec, (s) => {
      writeFile(s, "config.json", JSON.stringify({ pruneNudge: false }));
      seedKeptRun(s, { repo, run: "run-1", launcher: "sess-1" });
    });

    assertParity("leaf-silent", { ...baseSpec, env: { SWARM_LEAF: "1" } }, (s) => {
      seedKeptRun(s, { repo, run: "run-1", launcher: "sess-1" });
    });

    assertParity("autonomous-silent", { ...baseSpec, env: { CORRELATION_ID: "corr-1" } }, (s) => {
      seedKeptRun(s, { repo, run: "run-1", launcher: "sess-1" });
    });

    assertParity("stop-via-agy-entrypoint", {
      ...baseSpec,
      event: "Stop",
      env: { CLAUDE_CODE_ENTRYPOINT: "sdk-agy" },
      stdin: JSON.stringify({ cwd: repo, session_id: "sess-1" }),
    }, (s) => {
      seedKeptRun(s, { repo, run: "run-1", launcher: "sess-1" });
    });

    assertParity("stop-via-codex-payload", {
      ...baseSpec,
      event: "Stop",
      stdin: JSON.stringify({ cwd: repo, session_id: "sess-1", hook_event_name: "Stop" }),
    }, (s) => {
      seedKeptRun(s, { repo, run: "run-1", launcher: "sess-1" });
    });

    const { rust: agyPrune } = assertParity("through-agy-hook-stop", {
      target: "hooks/agy-hook.mjs",
      event: "Stop",
      host: "antigravity",
      args: ["hooks/prune-nudge.mjs"],
      stdin: JSON.stringify({ hookEventName: "Stop", workspacePaths: [repo], conversationId: "sess-1" }),
    }, (s) => {
      seedKeptRun(s, { repo, run: "run-1", launcher: "sess-1" });
    });
    assert.match(agyPrune.stdout, /"decision":"continue"/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("parity: grade-nudge (disabled, enabled, graded, waived, live, Stop, agy)", () => {
  const repo = makeGitRepo();
  try {
    const baseSpec = {
      target: "hooks/grade-nudge.mjs",
      event: "UserPromptSubmit",
      cwd: repo,
      stdin: JSON.stringify({ cwd: repo, session_id: "sess-1", hook_event_name: "UserPromptSubmit" }),
    };

    assertParity("grading-disabled-default", baseSpec, (s) => {
      seedKeptRun(s, { repo, run: "run-1", withTree: false });
    });

    const { rust } = assertParity("grading-enabled-ungraded", baseSpec, (s) => {
      writeFile(s, "config.json", JSON.stringify({ grading: { enabled: true } }));
      seedKeptRun(s, { repo, run: "run-1", withTree: false });
    });
    assert.match(rust.stdout, /grade/i);

    assertParity("already-graded-in-scores", baseSpec, (s) => {
      writeFile(s, "config.json", JSON.stringify({ grading: { enabled: true } }));
      seedKeptRun(s, { repo, run: "run-1", withTree: false });
      const rd = join(s, "output", runsKeyFor(repo), "run-1");
      writeFile(s, "model-scores.jsonl", `${JSON.stringify({ resultsDir: rd, score: 5 })}\n`);
    });

    assertParity("waived-run-silent", baseSpec, (s) => {
      writeFile(s, "config.json", JSON.stringify({ grading: { enabled: true } }));
      seedKeptRun(s, { repo, run: "run-1", withTree: false, waived: true });
    });

    assertParity("live-run-skipped", baseSpec, (s) => {
      writeFile(s, "config.json", JSON.stringify({ grading: { enabled: true } }));
      seedKeptRun(s, { repo, run: "run-live", withTree: false, live: true });
    });

    const { rust: agyGrade } = assertParity("grade-stop-via-agy-hook", {
      target: "hooks/agy-hook.mjs",
      event: "Stop",
      host: "antigravity",
      args: ["hooks/grade-nudge.mjs"],
      stdin: JSON.stringify({ hookEventName: "Stop", workspacePaths: [repo], conversationId: "sess-1" }),
    }, (s) => {
      writeFile(s, "config.json", JSON.stringify({ grading: { enabled: true } }));
      seedKeptRun(s, { repo, run: "run-1", withTree: false });
    });
    assert.match(agyGrade.stdout, /"decision":"continue"/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

function makeGitOnlyPath() {
  const dir = mkdtempSync(join(tmpdir(), "swarm-git-only-"));
  const lookup = spawnSync(process.platform === "win32" ? "where" : "which", ["git"], {
    encoding: "utf8",
    windowsHide: true,
  });
  const gitBin = (lookup.stdout || "").trim().split(/\r?\n/)[0]?.trim();
  if (gitBin && existsSync(gitBin)) {
    if (process.platform === "win32") {
      const gitDir = dirname(gitBin);
      if (!existsSync(join(gitDir, "node.exe"))) {
        return { dir: gitDir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
      }
    } else {
      symlinkSync(gitBin, join(dir, "git"));
    }
  }
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("no-node: prune-nudge, grade-nudge, and agy-hook Stop run without Node on PATH", () => {
  const repo = makeGitRepo();
  const stateDir = mkdtempSync(join(tmpdir(), "swarm-pb-nonode-"));
  const gitOnly = makeGitOnlyPath();
  try {
    writeFile(stateDir, "config.json", JSON.stringify({ grading: { enabled: true } }));
    seedKeptRun(stateDir, { repo, run: "run-1", launcher: "sess-1" });

    const p = runEntry("rust", {
      target: "hooks/prune-nudge.mjs",
      event: "UserPromptSubmit",
      stateDir,
      cwd: repo,
      env: { PATH: gitOnly.dir },
      stdin: JSON.stringify({ cwd: repo, session_id: "sess-1", hook_event_name: "UserPromptSubmit" }),
    });
    eq(p.status, 0);
    assert.match(p.stdout, /worktree/i);

    const g = runEntry("rust", {
      target: "hooks/grade-nudge.mjs",
      event: "UserPromptSubmit",
      stateDir,
      cwd: repo,
      noNode: true,
      stdin: JSON.stringify({ cwd: repo, session_id: "sess-1", hook_event_name: "UserPromptSubmit" }),
    });
    eq(g.status, 0);
    assert.match(g.stdout, /grade/i);

    const agy = runEntry("rust", {
      target: "hooks/agy-hook.mjs",
      event: "Stop",
      host: "antigravity",
      args: ["hooks/grade-nudge.mjs"],
      stateDir,
      cwd: repo,
      noNode: true,
      stdin: JSON.stringify({ hookEventName: "Stop", workspacePaths: [repo], conversationId: "sess-1" }),
    });
    eq(agy.status, 0);
    assert.match(agy.stdout, /"decision":"continue"/);
  } finally {
    gitOnly.cleanup();
    rmSync(repo, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  }
});
