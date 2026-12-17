// The default results directory: the output/ data root, the pre-upgrade runs/ root it is
// unioned with during cutover, the same-name conflict rule, the injected skeleton verdict,
// and the miss-aware lookup the WSL keys share. Split from manifest.test.mjs: that file
// was grown past the file-size bar by the cutover rows.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, ok, deepEqual } from "node:assert/strict";
import { writeFileSync, rmSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { defaultResultsDir, latestRunDir, latestRunDirOrNull } from "../src/manifest.mjs";
import { loadManifest } from "./helpers/repo-io.mjs";
import { CFG, writeManifest, tmp, errorsOf, claudeTask } from "./helpers/manifest-fixtures.mjs";

// ── resultsDir default ────────────────────────────────────────────────────────
// Run artefacts live under <home>/output (data), never under .worktrees (scratch).
// While pre-upgrade runs still sit under <home>/runs, a bare re-run must resume the
// highest one there rather than mint a cold output/<stem>-1 beside it.

test("default resultsDir mints under <home>/output/<encoded-repo-toplevel>/<stem>-1, and a bare re-run resumes the highest existing run under either root", () => {
  const dir = tmp();
  const prevHome = process.env.SWARM_HOME;
  const home = join(dir, "home");
  process.env.SWARM_HOME = home;
  const project = dir.replace(/[\\/:]/g, "-");
  const outputBase = join(home, "output", project);
  const legacyBase = join(home, "runs", project);
  // A run with completed history is non-empty; an empty dir is an empty side and
  // does not claim the name.
  const runWithHistory = (base, name) => {
    mkdirSync(join(base, name), { recursive: true });
    writeFileSync(join(base, name, "summary.json"), "{}");
  };
  try {
    const p = writeManifest(dir, { tasks: [claudeTask()] }, "sweep.json");
    // Nothing on disk: the fresh run lands under output/.
    equal(loadManifest(p, CFG, dir).resultsDir, join(outputBase, "sweep-1"));

    // A pre-migration run under runs/ is resumed where it still lives.
    runWithHistory(legacyBase, "sweep-1");
    runWithHistory(legacyBase, "sweep-3");
    equal(loadManifest(p, CFG, dir).resultsDir, join(legacyBase, "sweep-3"));

    // A post-migration run under output/ is resumed there; the highest number wins
    // across the two roots rather than whichever root is checked first.
    runWithHistory(outputBase, "sweep-4");
    equal(loadManifest(p, CFG, dir).resultsDir, join(outputBase, "sweep-4"));

    runWithHistory(legacyBase, "sweep-5");
    equal(loadManifest(p, CFG, dir).resultsDir, join(legacyBase, "sweep-5"));
  } finally {
    if (prevHome === undefined) delete process.env.SWARM_HOME; else process.env.SWARM_HOME = prevHome;
  }
});

const repoKey = (dir) => dir.replace(/[\\/:]/g, "-");

function seedRun(dir, ...parts) {
  const p = join(dir, ...parts);
  mkdirSync(p, { recursive: true });
  writeFileSync(join(p, "summary.json"), "{}");
  return p;
}

function withHome(dir, fn) {
  const prevHome = process.env.SWARM_HOME;
  process.env.SWARM_HOME = join(dir, "home");
  try { return fn(join(dir, "home"));
  } finally {
    if (prevHome === undefined) delete process.env.SWARM_HOME; else process.env.SWARM_HOME = prevHome;
  }
}

test("default resultsDir is <home>/output/<encoded-repo-toplevel>/<stem>-1, reusing highest existing n for resume", () => {
  const dir = tmp();
  try {
    withHome(dir, (home) => {
      const base = join(home, "output", repoKey(dir));
      const p = writeManifest(dir, { tasks: [claudeTask()] }, "sweep.json");
      const plan1 = loadManifest(p, CFG, dir);
      equal(plan1.resultsDir, join(base, "sweep-1"));

      mkdirSync(join(base, "sweep-1"), { recursive: true });
      mkdirSync(join(base, "sweep-3"), { recursive: true });
      const plan2 = loadManifest(p, CFG, dir);
      equal(plan2.resultsDir, join(base, "sweep-3"));
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("defaultResultsDir mints under the supplied home's output and never the legacy runs root", () => {
  const dir = tmp();
  try {
    const home = join(dir, "custom-home");
    const p = writeManifest(dir, { tasks: [claudeTask()] }, "sweep.json");
    const target = defaultResultsDir(p, dir, undefined, { home });
    equal(target, join(home, "output", repoKey(dir), "sweep-1"));
    ok(!target.includes(`${join(home, "runs")}`), target);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a bare re-run resumes the highest run still under the legacy runs root", () => {
  const dir = tmp();
  try {
    withHome(dir, (home) => {
      const legacyBase = join(home, "runs", repoKey(dir));
      seedRun(legacyBase, "sweep-2");
      const p = writeManifest(dir, { tasks: [claudeTask()] }, "sweep.json");
      equal(loadManifest(p, CFG, dir).resultsDir, join(legacyBase, "sweep-2"));
      equal(defaultResultsDir(p, dir), join(legacyBase, "sweep-2"));

      // The post-upgrade root exists but holds no run of this name: the legacy run wins.
      mkdirSync(join(home, "output", repoKey(dir)), { recursive: true });
      equal(defaultResultsDir(p, dir), join(legacyBase, "sweep-2"));
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an empty side is ignored and the non-empty run resolves, in either root", () => {
  const dir = tmp();
  try {
    withHome(dir, (home) => {
      const outBase = join(home, "output", repoKey(dir));
      const legacyBase = join(home, "runs", repoKey(dir));
      const p = writeManifest(dir, { tasks: [claudeTask()] }, "sweep.json");

      // Non-empty under output/, an empty <stem>-2 beside it under runs/.
      const outRun = seedRun(outBase, "sweep-2");
      mkdirSync(join(legacyBase, "sweep-2"), { recursive: true });
      equal(defaultResultsDir(p, dir), outRun);

      // The inverse: non-empty under runs/, an empty <stem>-3 beside it under output/.
      const legacyRun = seedRun(legacyBase, "sweep-3");
      mkdirSync(join(outBase, "sweep-3"), { recursive: true });
      equal(defaultResultsDir(p, dir), legacyRun);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a bare re-run resumes the one root that holds the name, even when that run dir is empty", () => {
  const dir = tmp();
  try {
    withHome(dir, (home) => {
      // Only runs/ holds the name, and it is empty: the one root that holds it wins, so
      // a bare re-run resumes where it did rather than minting output/<stem>-1 beside it.
      const legacyRun = join(home, "runs", repoKey(dir), "sweep-1");
      mkdirSync(legacyRun, { recursive: true });
      const p = writeManifest(dir, { tasks: [claudeTask()] }, "sweep.json");
      equal(defaultResultsDir(p, dir), legacyRun);
      equal(loadManifest(p, CFG, dir).resultsDir, legacyRun);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a run name held non-empty in both roots is refused, never picked, and names the way out", () => {
  const dir = tmp();
  try {
    withHome(dir, (home) => {
      const outRun = seedRun(home, "output", repoKey(dir), "sweep-2");
      const legacyRun = seedRun(home, "runs", repoKey(dir), "sweep-2");
      const p = writeManifest(dir, { tasks: [claudeTask()] }, "sweep.json");

      const resolved = defaultResultsDir(p, dir);
      equal(typeof resolved, "object");
      deepEqual(resolved.conflict, [outRun, legacyRun]);

      const errs = errorsOf(() => loadManifest(p, CFG, dir));
      const text = errs.join("\n");
      ok(text.includes(outRun), text);
      ok(text.includes(legacyRun), text);
      ok(/inspect/i.test(text), text);
      ok(/preserve/i.test(text), text);
      ok(/reconcile/i.test(text), text);
      ok(text.includes("resultsDir"), text);
      ok(/migrate-home/.test(text) && /refuses|refuse/i.test(text), "must not send the operator to migrate-home alone: " + text);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the conflict remedy renders both runnable status commands with the two actual paths", () => {
  const dir = tmp();
  try {
    withHome(dir, (home) => {
      const outRun = seedRun(home, "output", repoKey(dir), "sweep-2");
      const legacyRun = seedRun(home, "runs", repoKey(dir), "sweep-2");
      const p = writeManifest(dir, { tasks: [claudeTask()] }, "sweep.json");
      const text = errorsOf(() => loadManifest(p, CFG, dir)).join("\n");
      ok(text.includes(`swarm status "${outRun}"`), text);
      ok(text.includes(`swarm status "${legacyRun}"`), text);
      ok(!text.includes("swarm status <dir>"), `the remedy must render the actual paths, not a placeholder: ${text}`);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the injected skeleton classifier decides the empty side of a same-name pair", () => {
  const dir = tmp();
  try {
    withHome(dir, (home) => {
      const outRun = seedRun(home, "output", repoKey(dir), "sweep-2");
      const legacyRun = seedRun(home, "runs", repoKey(dir), "sweep-2");
      const p = writeManifest(dir, { tasks: [claudeTask()] }, "sweep.json");

      // Both sides hold entries; the caller says the legacy one is an unstarted skeleton.
      const isSkeleton = (candidate) => candidate === legacyRun;
      equal(defaultResultsDir(p, dir, undefined, { isSkeleton }), outRun);
      equal(loadManifest(p, CFG, dir, { isSkeleton }).resultsDir, outRun);

      // ...and the inverse, through the loader too.
      const other = (candidate) => candidate === outRun;
      equal(loadManifest(p, CFG, dir, { isSkeleton: other }).resultsDir, legacyRun);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an explicit manifest resultsDir resolves against cwd verbatim, never under outputRoot", () => {
  const dir = tmp();
  try {
    withHome(dir, (home) => {
      seedRun(home, "output", repoKey(dir), "sweep-2");
      const p = writeManifest(dir, { resultsDir: "chosen/run", tasks: [claudeTask()] }, "sweep.json");
      const plan = loadManifest(p, CFG, dir);
      equal(plan.resultsDir, join(dir, "chosen", "run"));
      ok(!plan.resultsDir.startsWith(join(home, "output")), plan.resultsDir);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("latestRunDirOrNull is a miss for an absent base or no matching run; latestRunDir still synthesizes -1", () => {
  const dir = tmp();
  try {
    const p = writeManifest(dir, { tasks: [claudeTask()] }, "sweep.json");
    const base = join(dir, "service-key");
    equal(latestRunDirOrNull(base, p), null);
    mkdirSync(join(base, "other-2"), { recursive: true });
    equal(latestRunDirOrNull(base, p), null);
    mkdirSync(join(base, "sweep-2"), { recursive: true });
    equal(latestRunDirOrNull(base, p), join(base, "sweep-2"));
    equal(latestRunDir(base, p), join(base, "sweep-2"));
    equal(latestRunDir(join(dir, "absent"), p), join(dir, "absent", "sweep-1"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a run name holding history under both roots is refused with both paths and the way out", () => {
  const dir = tmp();
  const prevHome = process.env.SWARM_HOME;
  const home = join(dir, "home");
  process.env.SWARM_HOME = home;
  const project = dir.replace(/[\\/:]/g, "-");
  const outputRun = join(home, "output", project, "twin-2");
  const legacyRun = join(home, "runs", project, "twin-2");
  const withHistory = (runDir) => {
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, "summary.json"), "{}");
  };
  try {
    withHistory(outputRun);
    withHistory(legacyRun);
    const p = writeManifest(dir, { tasks: [claudeTask()] }, "twin.json");
    // The refusal comes from loadManifest, so preview and its --confirm
    // re-validation (one shared validatePlan path) refuse identically.
    const errs = errorsOf(() => loadManifest(p, CFG, dir));
    const text = errs.join("\n");
    ok(text.includes(outputRun), text);
    ok(text.includes(legacyRun), text);
    ok(/inspect/i.test(text), text);
    ok(/preserve/i.test(text), text);
    ok(/resultsDir/.test(text), text);
    ok(/reconcile/i.test(text), text);
    // `migrate-home` may be named only to warn against it: the mover refuses this same
    // state, so it is never offered as the way out on its own.
    ok(!/migrate-home/.test(text) || /migrate-home[^.]*refuses/i.test(text),
      "migrate-home is not the way out — if named, it must say it refuses this state");

    // One empty side is ignored: the run resolves under the non-empty root.
    rmSync(outputRun, { recursive: true, force: true });
    mkdirSync(outputRun, { recursive: true });
    equal(loadManifest(p, CFG, dir).resultsDir, legacyRun);

    // An explicit resultsDir never reaches the resolver, even while both sides
    // hold history.
    withHistory(outputRun);
    const explicit = writeManifest(dir, { resultsDir: "out", tasks: [claudeTask()] }, "explicit.json");
    equal(loadManifest(explicit, CFG, dir).resultsDir, join(dir, "out"));
  } finally {
    if (prevHome === undefined) delete process.env.SWARM_HOME; else process.env.SWARM_HOME = prevHome;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an injected skeleton classifier makes a crashed run the empty side, under the configured lease", () => {
  const dir = tmp();
  const prevHome = process.env.SWARM_HOME;
  const home = join(dir, "home");
  process.env.SWARM_HOME = home;
  const project = dir.replace(/[\\/:]/g, "-");
  const outputRun = join(home, "output", project, "resume-2");
  const legacyRun = join(home, "runs", project, "resume-2");
  try {
    mkdirSync(outputRun, { recursive: true });
    writeFileSync(join(outputRun, "summary.json"), "{}");
    // A crashed claim's residue: a dead engine.lock and nothing else.
    mkdirSync(legacyRun, { recursive: true });
    writeFileSync(join(legacyRun, "engine.lock"), "2020-01-01T00:00:00.000Z 4242 host\n");
    const p = writeManifest(dir, { tasks: [claudeTask()] }, "resume.json");

    // No classifier: the residue counts as a run and both sides conflict.
    const errs = errorsOf(() => loadManifest(p, CFG, dir));
    ok(errs.join("\n").includes(legacyRun));

    // With the classifier injected, the skeleton is the empty side and the real
    // run resolves; the classifier sees the effective lease from the config,
    // not stale()'s 15 s default.
    const seen = [];
    const isSkeleton = (runDir, opts) => {
      seen.push({ runDir, opts });
      return runDir === legacyRun;
    };
    const cfg = { ...CFG, heartbeatSecs: 60 };
    equal(loadManifest(p, cfg, dir, { isSkeleton }).resultsDir, outputRun);
    ok(seen.length > 0, "the injected classifier is called");
    for (const call of seen) equal(call.opts.heartbeatMs, 60_000);
  } finally {
    if (prevHome === undefined) delete process.env.SWARM_HOME; else process.env.SWARM_HOME = prevHome;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("latestRunDirOrNull reports a miss instead of synthesizing <stem>-1 for an absent base", () => {
  const dir = tmp();
  try {
    const p = writeManifest(dir, { tasks: [claudeTask()] }, "probe.json");

    // An absent base is a miss; latestRunDir still synthesizes -1, which is why
    // the WSL two-key lookup needs the miss-aware form.
    const absent = join(dir, "no-such-base");
    equal(latestRunDirOrNull(absent, p), null);
    equal(latestRunDir(absent, p), join(absent, "probe-1"));

    // A base holding runs but none for this stem is still a miss.
    const other = join(dir, "other-base");
    mkdirSync(join(other, "probeish-2"), { recursive: true });
    equal(latestRunDirOrNull(other, p), null);

    // Otherwise it is the highest matching run, exactly as latestRunDir names it.
    const base = join(dir, "base");
    mkdirSync(join(base, "probe-1"), { recursive: true });
    mkdirSync(join(base, "probe-4"), { recursive: true });
    equal(latestRunDirOrNull(base, p), join(base, "probe-4"));

    // The args fingerprint is part of the stem, as for latestRunDir.
    mkdirSync(join(base, "probe.ab12cd34-3"), { recursive: true });
    equal(latestRunDirOrNull(base, p, "ab12cd34"), join(base, "probe.ab12cd34-3"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

