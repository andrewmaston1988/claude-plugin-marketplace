// Run home: the results directory is keyed on the repo toplevel, so a dispatch
// from any subdirectory resumes the same run — while a non-repo, or a repo
// outside allowedRoots, is refused.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, ok } from "node:assert/strict";
import { writeFileSync, rmSync, mkdirSync, realpathSync, existsSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { realRepoToplevel, defaultResultsDir } from "../src/manifest.mjs";
import { runsKeyFor } from "../src/config.mjs";
import * as worktree from "../src/worktree.mjs";
import { loadManifest } from "./helpers/repo-io.mjs";
import { runCli } from "./helpers/cli.mjs";
import { CFG, writeManifest, tmp, errorsOf, claudeTask } from "./helpers/manifest-fixtures.mjs";

// ── run home: keyed on the repo toplevel ─────────────────────────────────────
test("run home: a non-repo dispatch is refused with the cd <repo> instruction", () => {
  const dir = tmp();
  try {
    const p = writeManifest(dir, { tasks: [claudeTask()] });
    const errs = errorsOf(() => loadManifest(p, CFG, dir, { io: { repoToplevel: () => null, repoLookup: () => ({ none: "not-a-repo" }) } }));
    ok(errs.some((e) => e.includes("is not inside a git repository") && e.includes('swarm run "')), errs.join("\n"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("run home: a non-repo dispatch is refused for a registry manifest too", () => {
  const dir = tmp();
  try {
    const p = writeManifest(dir, { tasks: [claudeTask()] });
    const errs = errorsOf(() => loadManifest(p, CFG, dir, { fromRegistry: true, io: { repoToplevel: () => null, repoLookup: () => ({ none: "not-a-repo" }) } }));
    ok(errs.some((e) => e.includes("is not inside a git repository")), errs.join("\n"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

function withHome(dir, fn) {
  const prev = process.env.SWARM_HOME;
  process.env.SWARM_HOME = join(dir, "home");
  try { fn(); } finally {
    if (prev === undefined) delete process.env.SWARM_HOME; else process.env.SWARM_HOME = prev;
  }
}

// The run gate bounds the run's REPO, not just each leaf's cwd, so the fixtures below that
// stub a toplevel outside the tmpdir must let claude's roots cover the stubbed path.
const CFG_PROJ = { ...CFG, providers: { claude: { enabled: true, allowedRoots: [tmpdir(), "C:/proj"] } } };

test("run home: a subdirectory dispatch is filed under the repo toplevel's key", () => {
  const dir = tmp();
  try {
    withHome(dir, () => {
      const sub = join(dir, "sub");
      mkdirSync(sub);
      const p = writeManifest(dir, { tasks: [claudeTask()] }, "m.json");
      const plan = loadManifest(p, CFG_PROJ, sub, { io: { repoToplevel: () => "C:/proj/repo", repoLookup: () => ({ repo: "C:/proj/repo" }) } });
      equal(plan.resultsDir, join(dir, "home", "output", "C--proj-repo", "m-1"));
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("run home: dispatches from the toplevel and a subdirectory resume the same run", () => {
  const dir = tmp();
  try {
    withHome(dir, () => {
      const sub = join(dir, "sub");
      mkdirSync(sub);
      // The retained pre-upgrade run: a completed result, not an empty directory — an
      // entryless side is the empty side, and two empty sides mint under output/.
      const want = join(dir, "home", "runs", "C--proj-repo", "m-1");
      mkdirSync(join(want, "results"), { recursive: true });
      writeFileSync(join(want, "results", "a.json"), '{"state":"ok"}\n');
      const p = writeManifest(dir, { tasks: [claudeTask()] }, "m.json");
      const io = { repoToplevel: () => "C:/proj/repo", repoLookup: () => ({ repo: "C:/proj/repo" }) };
      equal(loadManifest(p, CFG_PROJ, dir, { io }).resultsDir, want);
      equal(loadManifest(p, CFG_PROJ, sub, { io }).resultsDir, want);
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── the read union: output/ and the legacy runs/ ─────────────────────────────
// Until the move, history lives under runs/ while the next dispatch lands under
// output/. Every reader sees both as one estate; a run name present and non-empty
// in both is a conflict, never a coin toss.

const PROJECT = "C--proj-repo";
const TOPLEVEL = "C:/proj/repo";
const RUN_IO = { repoToplevel: () => TOPLEVEL, repoLookup: () => ({ repo: TOPLEVEL }) };
const runAt = (home, root, name) => join(home, root, PROJECT, name);

// A run dir with history in it — an entry outside the unstarted-skeleton allowed set.
function markNonEmpty(runDir) {
  mkdirSync(join(runDir, "results"), { recursive: true });
  writeFileSync(join(runDir, "results", "leaf.json"), '{"state":"ok"}\n');
}

function conflictPaths(value) {
  ok(value && typeof value === "object" && Array.isArray(value.conflict),
    `expected a conflict object with both paths, got ${JSON.stringify(value)}`);
  return value.conflict;
}

const samePaths = (actual, expected) => deepEqual([...actual].sort(), [...expected].sort());

test("read roots: output first, legacy runs second, and only the roots that exist", () => {
  const dir = tmp();
  try {
    const home = join(dir, "fixture-home");
    equal(worktree.outputRoot(home), join(home, "output"));
    equal(worktree.legacyRunsRoot(home), join(home, "runs"));
    deepEqual(worktree.readRoots(home), [], "neither root exists → nothing to read");
    mkdirSync(join(home, "runs"), { recursive: true });
    deepEqual(worktree.readRoots(home), [join(home, "runs")]);
    mkdirSync(join(home, "output"), { recursive: true });
    deepEqual(worktree.readRoots(home), [join(home, "output"), join(home, "runs")],
      "the new root is first, the legacy root second");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("run roots: one existing side resolves, an empty side never outvotes history, both non-empty conflict", () => {
  const dir = tmp();
  try {
    const home = join(dir, "fixture-home");
    const out = runAt(home, "output", "m-1");
    const legacy = runAt(home, "runs", "m-1");
    const look = (isSkeleton = () => false) => worktree.runRootsFor(home, PROJECT, "m-1", { heartbeatMs: 15_000, isSkeleton });

    equal(look(), null, "neither root holds the name");

    markNonEmpty(legacy);
    equal(look(), legacy, "a pre-upgrade run still under runs/ is the one directory that holds it");

    markNonEmpty(out);
    samePaths(conflictPaths(look()), [out, legacy], "two non-empty sides are a conflict, not a precedence rule");

    equal(look((d) => d === legacy), out, "an unstarted legacy skeleton is the empty side");
    equal(look((d) => d === out), legacy, "and an unstarted output skeleton is the empty side too");
    samePaths(conflictPaths(look()), [out, legacy], "one empty side never hides the non-empty one");

    rmSync(out, { recursive: true, force: true });
    rmSync(legacy, { recursive: true, force: true });
    mkdirSync(legacy, { recursive: true });
    equal(look(), legacy, "only one root holds it: that root wins, even though the run dir is empty");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("resume: a bare re-run resumes the run it was given under either root", () => {
  const dir = tmp();
  try {
    const home = join(dir, "fixture-home");
    const p = writeManifest(dir, { tasks: [claudeTask()] }, "m.json");
    const opts = { home, heartbeatMs: 15_000, isSkeleton: () => false };

    markNonEmpty(runAt(home, "runs", "m-2"));
    equal(defaultResultsDir(p, TOPLEVEL, undefined, opts), runAt(home, "runs", "m-2"),
      "history still under runs/ is resumed, never a cold output/ run");
    rmSync(join(home, "runs"), { recursive: true, force: true });

    markNonEmpty(runAt(home, "output", "m-2"));
    equal(defaultResultsDir(p, TOPLEVEL, undefined, opts), runAt(home, "output", "m-2"));

    // The highest <stem>-n is chosen across both roots, then resolved by that name.
    markNonEmpty(runAt(home, "runs", "m-3"));
    equal(defaultResultsDir(p, TOPLEVEL, undefined, opts), runAt(home, "runs", "m-3"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("resume: loadManifest reads both roots for the target a bare re-run resumes", () => {
  const dir = tmp();
  try {
    withHome(dir, () => {
      const home = join(dir, "home");
      const p = writeManifest(dir, { tasks: [claudeTask()] }, "m.json");
      markNonEmpty(runAt(home, "output", "m-2"));
      equal(loadManifest(p, CFG_PROJ, dir, { isSkeleton: () => false, io: RUN_IO }).resultsDir,
        runAt(home, "output", "m-2"));

      // The loader sees the legacy root too: a higher pre-upgrade run wins.
      markNonEmpty(runAt(home, "runs", "m-3"));
      equal(loadManifest(p, CFG_PROJ, dir, { isSkeleton: () => false, io: RUN_IO }).resultsDir,
        runAt(home, "runs", "m-3"));
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("resume: the same non-empty name under both roots is a conflict, not a pick", () => {
  const dir = tmp();
  try {
    const home = join(dir, "fixture-home");
    const p = writeManifest(dir, { tasks: [claudeTask()] }, "m.json");
    const out = runAt(home, "output", "m-2");
    const legacy = runAt(home, "runs", "m-2");
    markNonEmpty(out);
    markNonEmpty(legacy);

    samePaths(conflictPaths(defaultResultsDir(p, TOPLEVEL, undefined, {
      home, heartbeatMs: 15_000, isSkeleton: () => false,
    })), [out, legacy]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("resume: an unstarted run skeleton is the empty side in every partial shape", async () => {
  const { unstartedRunSkeleton } = await import("../src/engine-lock.mjs");
  const dir = tmp();
  try {
    const home = join(dir, "fixture-home");
    const p = writeManifest(dir, { tasks: [claudeTask()] }, "m.json");
    const out = runAt(home, "output", "m-2");
    const legacy = runAt(home, "runs", "m-2");
    const opts = { home, heartbeatMs: 15_000, isSkeleton: unstartedRunSkeleton };
    markNonEmpty(out);

    const writeDeadLock = () => {
      const lock = join(legacy, "engine.lock");
      writeFileSync(lock, "2000-01-01T00:00:00.000Z\n");
      const dead = new Date("2000-01-01T00:00:00.000Z");
      utimesSync(lock, dead, dead); // a pid-less lock is dead only once aged past the lease
    };
    const shapes = [
      ["only a dead engine.lock", () => { mkdirSync(legacy, { recursive: true }); writeDeadLock(); }],
      ["a dead engine.lock and an empty results/", () => {
        mkdirSync(join(legacy, "results"), { recursive: true });
        writeDeadLock();
      }],
      ["the claim, the empty results/ and .gitignore", () => {
        mkdirSync(join(legacy, "results"), { recursive: true });
        writeFileSync(join(legacy, ".gitignore"), "results/*\n");
        writeDeadLock();
      }],
      ["scheduler startup residue before the first heartbeat", () => {
        mkdirSync(join(legacy, "results"), { recursive: true });
        writeFileSync(join(legacy, "bases.json"), "{}\n");
        writeFileSync(join(legacy, "manifest.json"), '{"tasks":[]}\n');
        writeFileSync(join(legacy, "run.log"), '{"event":"run-start"}\n{"event":"bases"}\n');
      }],
    ];
    for (const [label, shape] of shapes) {
      rmSync(legacy, { recursive: true, force: true });
      shape();
      equal(defaultResultsDir(p, TOPLEVEL, undefined, opts), out, `${label} must resolve to the surviving run, not a conflict`);
    }

    // Any event beyond the startup run-start/bases pair makes the dir non-empty.
    rmSync(legacy, { recursive: true, force: true });
    mkdirSync(legacy, { recursive: true });
    writeFileSync(join(legacy, "run.log"), '{"event":"run-start"}\n{"event":"bases"}\n{"event":"heartbeat"}\n');
    samePaths(conflictPaths(defaultResultsDir(p, TOPLEVEL, undefined, opts)), [out, legacy],
      "a run.log with a later event is a real run, not a skeleton");

    // A live claim is never a skeleton: it is the run the mover must protect.
    rmSync(legacy, { recursive: true, force: true });
    mkdirSync(legacy, { recursive: true });
    writeFileSync(join(legacy, "engine.lock"), `${new Date().toISOString()} ${process.pid}\n`);
    samePaths(conflictPaths(defaultResultsDir(p, TOPLEVEL, undefined, opts)), [out, legacy],
      "a live engine.lock keeps the tail shared");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("resume collision: loadManifest refuses naming both paths and the way out; an explicit resultsDir bypasses", async () => {
  const { unstartedRunSkeleton } = await import("../src/engine-lock.mjs");
  const dir = tmp();
  try {
    withHome(dir, () => {
      const home = join(dir, "home");
      const out = runAt(home, "output", "m-2");
      const legacy = runAt(home, "runs", "m-2");
      markNonEmpty(out);
      markNonEmpty(legacy);
      const p = writeManifest(dir, { tasks: [claudeTask()] }, "m.json");

      const errs = errorsOf(() => loadManifest(p, CFG_PROJ, dir, { isSkeleton: unstartedRunSkeleton, io: RUN_IO }));
      const text = errs.join("\n");
      ok(text.includes(out) && text.includes(legacy), `the refusal must name both run dirs; got:\n${text}`);
      const lower = text.toLowerCase();
      for (const step of ["inspect", "preserve", "resultsdir", "reconcile"]) {
        ok(lower.includes(step), `the refusal must tell the operator to ${step}; got:\n${text}`);
      }
      ok(lower.includes("swarm status") && lower.includes("swarm list"),
        `the refusal must name the inspect commands; got:\n${text}`);

      // An explicit resultsDir never reaches the resolver, so the conflict cannot block it.
      const chosen = join(dir, "chosen-run");
      const q = writeManifest(dir, { tasks: [claudeTask()], resultsDir: chosen }, "m.json");
      equal(loadManifest(q, CFG_PROJ, dir, { isSkeleton: unstartedRunSkeleton, io: RUN_IO }).resultsDir, chosen);
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("resume collision: preview and --confirm refuse identically, printing no manifest OK or resultsDir", () => {
  const dir = realpathSync(tmp());
  try {
    const git = (args) => {
      const r = spawnSync("git", args, { cwd: dir, encoding: "utf8", windowsHide: true });
      if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    };
    git(["init", "-q", "-b", "main"]);
    git(["config", "user.email", "t@t"]);
    git(["config", "user.name", "t"]);
    writeFileSync(join(dir, "seed.txt"), "seed\n");
    git(["add", "-A"]);
    git(["commit", "-qm", "init"]);

    const home = join(dir, "home");
    // A valid config, so the collision is the only thing the loader can refuse on.
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "config.json"), JSON.stringify({
      providers: { claude: { enabled: true, allowedRoots: [dir] } },
    }));
    const project = runsKeyFor(realpathSync(dir));
    const out = join(home, "output", project, "plan-2");
    const legacy = join(home, "runs", project, "plan-2");
    markNonEmpty(out);
    markNonEmpty(legacy);
    const p = writeManifest(dir, { tasks: [claudeTask()] }, "plan.json");
    const env = { SWARM_HOME: home, HOME: home, USERPROFILE: home };

    const preview = runCli(["run", p], { cwd: dir, env });
    equal(preview.status, 1, `preview:\n${preview.stdout}${preview.stderr}`);
    ok(preview.stderr.includes("manifest validation failed:"), preview.stderr);
    ok(preview.stderr.includes(out) && preview.stderr.includes(legacy), preview.stderr);
    ok(!preview.stdout.includes("manifest OK"), `a conflict is not approved:\n${preview.stdout}`);
    ok(!preview.stdout.includes("resultsDir:"), `a conflict prints no run target:\n${preview.stdout}`);

    const confirm = runCli(["run", p, "--confirm", "000000000000"], { cwd: dir, env });
    equal(confirm.status, 1, `confirm:\n${confirm.stdout}${confirm.stderr}`);
    ok(confirm.stderr.includes("manifest validation failed:"), confirm.stderr);
    ok(confirm.stderr.includes(out) && confirm.stderr.includes(legacy), confirm.stderr);
    ok(!confirm.stdout.includes("manifest OK"), `a conflict is not approved on confirm:\n${confirm.stdout}`);
    ok(!confirm.stdout.includes("resultsDir:"), `a conflict prints no run target on confirm:\n${confirm.stdout}`);

    // No run dir minted and no engine claim taken on either side.
    ok(!existsSync(join(home, "output", project, "plan-1")), "a refused conflict must not mint output/plan-1");
    ok(!existsSync(join(home, "runs", project, "plan-1")), "a refused conflict must not mint runs/plan-1");
    ok(!existsSync(join(out, "engine.lock")) && !existsSync(join(legacy, "engine.lock")),
      "a refused conflict must not claim either run");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("run home: allowedRoots bounds the repo for a Claude-only manifest too", () => {
  const dir = tmp();
  try {
    withHome(dir, () => {
      // Claude's OWN roots, nested spelling — the legacy top-level `provider` key resolves
      // onto ollama and has no say over a Claude-only run.
      const root = join(dir, "root");
      const inside = join(root, "repo");
      mkdirSync(inside, { recursive: true });
      const cfg = { ...CFG, providers: { claude: { enabled: true, allowedRoots: [root] } } };
      const p = writeManifest(dir, { tasks: [claudeTask({ cwd: inside })] });
      const outside = join(dir, "elsewhere");
      const errs = errorsOf(() => loadManifest(p, cfg, inside, { io: { repoToplevel: () => outside, repoLookup: () => ({ repo: outside }) } }));
      ok(errs.some((e) => e.includes(`this run's repo '${outside}'`) && e.includes("providers.claude.allowedRoots") && e.includes(root)), errs.join("\n"));
      loadManifest(p, cfg, inside, { io: { repoToplevel: () => inside, repoLookup: () => ({ repo: inside }) } });
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// Fail-open by design, as it always was: no roots declared for the providers a run seats
// states no policy, so the run gate adds nothing. checkGovernance still denies every leaf
// whose provider has no roots — the run is refused, just not by this gate.
test("run home: absent or empty allowedRoots leaves the run gate inert", () => {
  const dir = tmp();
  try {
    withHome(dir, () => {
      const p = writeManifest(dir, { tasks: [claudeTask()] });
      const io = { repoToplevel: () => join(dir, "anywhere"), repoLookup: () => ({ repo: join(dir, "anywhere") }) };
      const configs = [{ claude: { enabled: true } }, { claude: { enabled: true, allowedRoots: [] } }];
      for (const providers of configs) {
        const errs = errorsOf(() => loadManifest(p, { ...CFG, providers }, dir, { io }));
        ok(!errs.some((e) => e.includes("this run's repo")), errs.join("\n"));
      }
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// Real git, not the io stub: the stub IS realRepoToplevel's replacement, so only a
// genuine linked worktree can turn this red. Under `rev-parse --show-toplevel` the
// worktree answers with itself and the run home nests inside a previous run's tree.
test("realRepoToplevel: a linked worktree resolves to the MAIN worktree, not itself", () => {
  const dir = realpathSync(tmp());
  try {
    const repo = join(dir, "repo");
    mkdirSync(repo);
    const git = (args, cwd = repo) => {
      const r = spawnSync("git", args, { cwd, encoding: "utf8" });
      if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
      return r.stdout;
    };
    git(["init", "-q", "-b", "main"]);
    git(["config", "user.email", "t@t"]);
    git(["config", "user.name", "t"]);
    writeFileSync(join(repo, "a.txt"), "a\n");
    git(["add", "-A"]);
    git(["commit", "-qm", "init"]);

    const wt = join(dir, "wt");
    git(["worktree", "add", "-q", "-b", "side", wt]);

    const norm = (p) => p.split("\\").join("/");
    equal(norm(realRepoToplevel(wt)), norm(repo));
    equal(norm(realRepoToplevel(repo)), norm(repo));

    // A nested dir inside the linked worktree resolves the same way.
    const deep = join(wt, "sub");
    mkdirSync(deep);
    equal(norm(realRepoToplevel(deep)), norm(repo));

    git(["worktree", "remove", "--force", wt]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("realRepoToplevel: outside a repo is null", () => {
  const dir = realpathSync(tmp());
  try {
    equal(realRepoToplevel(dir), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
