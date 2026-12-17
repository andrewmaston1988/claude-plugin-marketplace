import "./helpers/isolate-home.mjs";
import { deepEqual, equal, match, ok, throws } from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runsKeyFor, swarmHome } from "../src/config.mjs";
import { legacyRunsRoot, outputRoot } from "../src/worktree.mjs";
import { unstartedRunSkeleton } from "../src/engine-lock.mjs";
import { serviceRunDir, serviceRunsBase, serviceRunsRoot } from "../src/wsl/run-dirs.mjs";
import { writeWslRecord } from "../src/wsl-record.mjs";
import { outboundRunPayload } from "../src/wsl/service.mjs";
import { createPathTranslator, stageManifest } from "../src/wsl/translate.mjs";
import { call, fixture, same, text } from "./helpers/wsl-exec-fixture.mjs";

test("manifest path fields and prompt paths round-trip in requester spelling", () => {
  const paths = createPathTranslator([
    { logical: "C:/repo", physical: "/srv/clones/repo", snapshot: "/srv/snapshots/repo" },
    { logical: "D:/My Code/x", physical: "/srv/clones/x" },
    { logical: "E:\\code\\z", physical: "/srv/clones/z" },
  ], { distro: "Ubuntu" });
  const share = "\\\\wsl$\\Ubuntu\\home\\alice\\report.md";
  const manifest = {
    cwd: "C:/repo/sub",
    resultsDir: share,
    tasks: [
      { cwd: "D:/My Code/x", outputDir: "E:\\code\\z\\out", prompt: "Read D:/My Code/x/src/main.mjs and [report](" + share + ")" },
      { prompt: "See 'D:/My Code/x/src/file with spaces.mjs' and https://example.com/docs." },
      { cwd: "C:/", outputDir: "C:/repo-other" },
    ],
  };

  const inbound = paths.inbound(manifest);
  equal(inbound.cwd, "/srv/snapshots/repo/sub");
  equal(inbound.resultsDir, "/home/alice/report.md");
  equal(inbound.tasks[0].cwd, "/srv/clones/x");
  equal(inbound.tasks[0].outputDir, "/srv/clones/z/out");
  equal(inbound.tasks[0].prompt, "Read /srv/clones/x/src/main.mjs and [report](/home/alice/report.md)");
  equal(inbound.tasks[1].prompt, "See '/srv/clones/x/src/file with spaces.mjs' and https://example.com/docs.");
  equal(inbound.tasks[2].cwd, "/mnt/c/");
  equal(inbound.tasks[2].outputDir, "/mnt/c/repo-other");
  deepEqual(outboundRunPayload(inbound, paths), manifest);
});

test("outbound result fields, digest, status and tree paths use requester spelling", () => {
  const paths = createPathTranslator([
    { logical: "C:/repo", physical: "/srv/clones/repo", snapshot: "/srv/snapshots/repo" },
    { logical: "D:\\My Code\\x", physical: "/srv/clones/x" },
  ], { distro: "Ubuntu" });
  const result = outboundRunPayload({
    result: { outputDir: "/srv/snapshots/repo/out", answer: "See /srv/clones/x/src/main.mjs." },
    digest: "[Report](/srv/clones/repo/report.md)",
    status: "resultsDir: /mnt/c/runs/one",
    trees: [{ repo: "/srv/clones/repo", path: "/srv/trees/leaf" }],
  }, paths);
  deepEqual(result, {
    result: { outputDir: "C:/repo/out", answer: "See D:\\My Code\\x\\src\\main.mjs." },
    digest: "[Report](C:/repo/report.md)",
    status: "resultsDir: C:/runs/one",
    trees: [{ repo: "C:/repo", path: "\\\\wsl.localhost\\Ubuntu\\srv\\trees\\leaf" }],
  });
});

test("request preparation stages parent and child manifests and translates the engine config and CLI", async () => {
  const f = fixture();
  const logical = "D:/My Code/x";
  f.repos = [{ ...f.repos[0], logical }];
  writeFileSync(f.configPath, JSON.stringify({
    allowedRoots: [f.base, "D:/My Code"],
    providers: { claude: { allowedRoots: ["D:/My Code"] } },
    notifyCmd: 'node "D:/My Code/x/notify.mjs"',
    wsl: { distro: "test", cloneRoot: "~/clones" },
  }));
  writeFileSync(join(f.logical, "m.json"), JSON.stringify({
    cwd: logical,
    tasks: [{ id: "child", manifest: ".\\child.json" }],
  }));
  writeFileSync(join(f.logical, "child.json"), JSON.stringify({
    tasks: [{ id: "leaf", cwd: logical, prompt: "Read {{args.file}} from " + logical }],
  }));

  const argv = [logical + "/m.json", "--args", JSON.stringify({ file: logical + "/src/one.js" })];
  const toLocal = (path) => {
    const slashed = path.replace(/\\/g, "/");
    return slashed.startsWith(logical) ? f.logical + slashed.slice(logical.length) : path;
  };
  const { code, lines } = await call(f, {
    cmd: "run", cwd: logical, argv: [...argv, "--resolved"], stub: "",
    seams: {
      toLocal,
      spawnEngine: async ({ args, cwd, env }, emit) => {
        const read = (file) => JSON.parse(readFileSync(file, "utf8"));
        equal(env.SWARM_PATH_MAP, undefined);
        const manifest = read(args[2]);
        ok(same(manifest.cwd, cwd));
        const child = read(manifest.tasks[0].manifest);
        equal(child.tasks[0].cwd, cwd);
        match(child.tasks[0].prompt, /\{\{args\.file\}\}/);
        equal(JSON.parse(args[4]).file, join(cwd, "src", "one.js"));
        const cfg = read(env.SWARM_CONFIG);
        ok(cfg.allowedRoots.includes(cwd));
        ok(cfg.providers.claude.allowedRoots.includes(cwd));
        equal(cfg.notifyCmd, 'node "' + f.logical + '/notify.mjs"');
        emit("out", "resolved manifest:");
        for (const line of JSON.stringify({ cwd, task: { path: join(cwd, "src", "one.js") } }, null, 2).split("\n")) emit("out", line);
        return 0;
      },
    },
  });

  equal(code, 0, JSON.stringify(lines));
  const output = text(lines, "out");
  equal(output[0], "resolved manifest:");
  deepEqual(JSON.parse(output.slice(1).join("\n")), {
    cwd: logical, task: { path: logical + "/src/one.js" },
  });

  const run = await call(f, {
    cmd: "run", cwd: logical, argv, stub: "",
    seams: {
      toLocal,
      spawnEngine: async ({ env }) => {
        ok(env.SWARM_CONFIRM_KEY);
        return 0;
      },
    },
  });
  equal(run.code, 0, JSON.stringify(run.lines));
});

// The staged manifest must name the service dir that actually holds the run. During the
// cutover a manifest can carry the legacy `runs/` spelling for a run the service already
// keyed under `output/`; re-hashing that spelling mints an empty dir and orphans the run.
test("stageManifest uses the service dir that holds the run, not a re-hash of its spelling", () => {
  // The anchor is recognised when its prefix is the current swarmHome().
  const requester = { base: swarmHome() };
  const held = join(requester.base, "output", "results");
  const handed = join(requester.base, "runs", "results");
  const serviceDir = serviceRunDir(held, serviceRunsRoot());
  mkdirSync(serviceDir, { recursive: true });
  writeWslRecord(serviceDir, { host: "test-host", requester: held, pathMap: [], pushed: {} });
  const dir = mkdtempSync(join(tmpdir(), "stage-manifest-"));
  const manifestPath = join(dir, "run.json");
  writeFileSync(manifestPath, JSON.stringify({ cwd: requester.base, resultsDir: handed, tasks: [] }));
  const stage = join(dir, "stage");
  mkdirSync(stage, { recursive: true });
  // The manifest is a real file on this host, so the translator's local side is this host's
  // own path: the default winToWsl would spell a /mnt path no Windows host can open.
  const paths = createPathTranslator([], { toLocal: (path) => path });
  const { destination } = stageManifest({ manifestPath, cwd: requester.base, fromRegistry: false, entries: [], args: [], paths, dir: stage });
  const staged = JSON.parse(readFileSync(destination, "utf8"));
  equal(staged.resultsDir, serviceDir, "the manifest names the dir that holds the run");
  ok(!existsSync(serviceRunDir(handed, serviceRunsRoot())), "no fresh dir is minted under the stale spelling");
});

// A 15 s default would call a 60 s-old startup claim stale and let the empty residue side
// lose silently, even though the operator configured a 60 s heartbeat where it is live.
test("stageManifest classifies a same-run pair with the configured heartbeat", () => {
  const project = runsKeyFor("/repo");
  const root = serviceRunsRoot();
  const outBase = serviceRunsBase(join(outputRoot(), project), root);
  const legacyBase = serviceRunsBase(join(legacyRunsRoot(), project), root);
  const outRun = join(outBase, "run-1");
  const legacyRun = join(legacyBase, "run-1");
  mkdirSync(outRun, { recursive: true });
  mkdirSync(legacyRun, { recursive: true });
  writeFileSync(join(outRun, "run.log"), "{}\n");
  const claim = join(legacyRun, "engine.lock");
  writeFileSync(claim, "\n");
  const old = new Date(Date.now() - 60_000);
  utimesSync(claim, old, old);

  const dir = mkdtempSync(join(tmpdir(), "stage-heartbeat-"));
  const manifestPath = join(dir, "run.json");
  writeFileSync(manifestPath, JSON.stringify({ cwd: "/repo/project", tasks: [] }));
  const entries = [{ logical: "/repo", physical: "/srv/repo" }];
  const paths = createPathTranslator([], {});
  const stage = (name) => {
    const d = join(dir, name);
    mkdirSync(d, { recursive: true });
    return d;
  };

  const picked = stageManifest({
    manifestPath, cwd: "/repo/project", fromRegistry: false, entries, args: [], paths, dir: stage("fast"), heartbeatMs: 15_000,
  });
  equal(JSON.parse(readFileSync(picked.destination, "utf8")).resultsDir, outRun,
    "under a 15 s lease the residue is stale, so the side holding history wins");

  throws(() => stageManifest({
    manifestPath, cwd: "/repo/project", fromRegistry: false, entries, args: [], paths, dir: stage("slow"), heartbeatMs: 60_000,
  }), /both WSL service keys/, "under the configured 60 s lease both sides hold history: refuse, never pick");
});

test("the empty/skeleton-side rule has one source, shared by worktree and the WSL resolver", async () => {
  const { runDirEmpty } = await import("../src/worktree.mjs");
  const dir = mkdtempSync(join(tmpdir(), "empty-side-"));
  const residue = join(dir, "residue");
  mkdirSync(join(residue, "results"), { recursive: true });
  const live = join(dir, "live");
  mkdirSync(live);
  writeFileSync(join(live, "run.log"), "{}\n");
  equal(runDirEmpty(residue, { isSkeleton: unstartedRunSkeleton }), true, "startup residue is the empty side");
  equal(runDirEmpty(live, { isSkeleton: unstartedRunSkeleton }), false, "a started run is not");
  const source = readFileSync(new URL("../src/wsl/translate.mjs", import.meta.url), "utf8");
  ok(!source.includes("function serviceRunEmpty"), "WSL must call the one rule, not keep a second copy");
});
