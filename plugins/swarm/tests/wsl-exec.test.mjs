import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, ok } from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { handleExec } from "../src/wsl/exec.mjs";
import { hostId } from "../src/wsl/paths.mjs";
import { readWslRecord, writeWslRecord } from "../src/wsl/push-back.mjs";
import { runScopeKey } from "../src/worktree.mjs";
import { askFixture, call, fixture, git, refOf, same, text, toLocal } from "./helpers/wsl-exec-fixture.mjs";

test("the engine child gets a staged manifest, plugin dir, session id and physical cwd", async () => {
  const f = fixture();
  let seen;
  const { code, lines } = await call(f, {
    cmd: "validate", argv: ["--flag", f.logical + "/manifest.json"], sessionId: "sess-1", stub: "",
    seams: { spawnEngine: async ({ cwd, args, env }) => {
      seen = { ...env, cwd, argv: args.slice(1), firstPath: env.PATH.split(delimiter)[0] };
      equal(JSON.parse(readFileSync(args[3], "utf8")).tasks[0].id, "one");
      return 0;
    } },
  });

  equal(code, 0, JSON.stringify(lines));
  equal(seen.SWARM_PATH_MAP, undefined);
  ok(same(seen.cwd, f.clonePath));
  equal(basename(seen.argv[2]), "manifest.json");
  ok(!existsSync(seen.argv[2]));
  equal(seen.argv[0], "validate");
  equal(seen.argv[1], "--flag");
  equal(seen.CLAUDE_CODE_SESSION_ID, "sess-1");
  ok(same(seen.SWARM_HOME, dirname(f.configPath)));
  ok(existsSync(join(seen.SWARM_LEAF_PLUGIN_DIR, "scripts", "swarm.mjs")));
  ok(existsSync(seen.SWARM_CONFIG));
  equal(JSON.parse(readFileSync(seen.SWARM_CONFIG, "utf8")).wsl, null);
  equal(seen.firstPath, dirname(process.execPath));
});

test("run pushes branches back and writes wsl.json with this host", async () => {
  const f = fixture();
  const leaf = `swarm/${runScopeKey(f.resultsDir)}/leaf`;
  const stub = `
    import { spawnSync } from "node:child_process";
    import { mkdirSync, writeFileSync } from "node:fs";
    const run = (...args) => { const r = spawnSync("git", args, { encoding: "utf8" }); if (r.status !== 0) throw new Error(r.stderr); };
    const physical = process.cwd();
    run("checkout", "-q", "-B", ${JSON.stringify(leaf)});
    run("commit", "-q", "--allow-empty", "-m", "leaf work");
    mkdirSync(${JSON.stringify(join(f.resultsDir, "trees"))}, { recursive: true });
    writeFileSync(${JSON.stringify(join(f.resultsDir, "trees", "leaf.json"))}, JSON.stringify({ name: "leaf", path: physical, branch: ${JSON.stringify(leaf)}, repo: physical, state: "ready" }));
    console.log("resultsDir: " + ${JSON.stringify(f.resultsDir)});
  `;

  const { code, lines } = await call(f, { cmd: "run", argv: ["m.json"], stub });

  equal(code, 0, JSON.stringify(lines));
  const sha = refOf(f.logical, leaf);
  ok(sha, "the leaf branch reached the logical repo");
  ok(text(lines, "out").some((l) => l.includes(`pushed ${leaf}`)));
  const rec = readWslRecord(f.resultsDir);
  equal(rec.host, hostId());
  deepEqual(rec.pushed, { [leaf]: sha });
  equal(rec.pathMap[0].logical, f.logical);
  equal(rec.pathMap[0].head, f.head);
});

test("a run's wsl.json holds its path map, snapshot and host while the engine still runs, with the earlier pushed map kept", async () => {
  const f = fixture();
  const stub = `
    import { readFileSync } from "node:fs";
    import { join } from "node:path";
    console.log("resultsDir: " + ${JSON.stringify(f.resultsDir)});
    const record = join(${JSON.stringify(f.resultsDir)}, "wsl.json");
    const read = () => JSON.parse(readFileSync(record, "utf8"));
    for (let i = 0; i < 200 && read().host === "earlier"; i++) await new Promise((r) => setTimeout(r, 25));
    const { equal } = await import("node:assert/strict");
    equal(read().pathMap[0].snapshot, process.cwd());
    console.log("read snapshot record");
  `;
  writeWslRecord(f.resultsDir, { host: "earlier", pathMap: [], pushed: { "swarm/x/leaf": "abc" }, failures: [] });

  const { code, lines } = await call(f, { cmd: "run", argv: ["m.json"], stub });

  equal(code, 0, JSON.stringify(lines));
  ok(text(lines, "out").includes("read snapshot record"));
  const during = readWslRecord(f.resultsDir);
  equal(during.host, hostId());
  equal(during.pathMap[0].logical, f.logical);
  ok(existsSync(during.pathMap[0].snapshot));
  deepEqual(during.pushed, { "swarm/x/leaf": "abc" });
});

function canCreateSymlink() {
  const dir = mkdtempSync(join(tmpdir(), "swarm-wsl-exec-link-"));
  try {
    symlinkSync(dir, join(dir, "probe"), "dir");
    return true;
  } catch (e) {
    if (e.code === "EPERM") return false;
    throw e;
  }
}

test("a clone under a symlinked cloneRoot is recorded by its real path", { skip: canCreateSymlink() ? false : "creating a symlink throws EPERM here" }, async () => {
  const f = fixture();
  const name = `link-clones-${randomUUID().slice(0, 8)}`;
  const target = join(f.base, "real-clones");
  mkdirSync(target);
  symlinkSync(target, join(homedir(), name), "dir");
  writeFileSync(f.configPath, JSON.stringify({ allowedRoots: [f.base], wsl: { distro: "test", cloneRoot: `~/${name}` } }));
  let physical;
  const { code, lines } = await call(f, {
    cmd: "validate", stub: "", seams: { spawnEngine: async ({ cwd }) => { physical = cwd; return 0; } },
  });

  equal(code, 0, JSON.stringify(lines));
  equal(physical, realpathSync(join(target, basename(f.logical))));
});

test("the boundary stages manifests and translates paths in arguments", async () => {
  let engineArgs;
  const seams = { spawnEngine: async ({ args }) => { engineArgs = args.slice(1); return 0; } };
  const { f } = await askFixture("");
  const question = `${f.logical}/src/x.mjs is wrong, why?`;

  const ask = await call(f, { cmd: "ask", argv: [f.resultsDir, "leaf", question, "--model", f.logical], stub: "", seams });
  equal(ask.code, 0, JSON.stringify(ask.lines));
  deepEqual(engineArgs.slice(2), ["leaf", f.clonePath + join("/src", "x.mjs") + " is wrong, why?", "--model", f.logical]);

  const validate = await call(f, {
    cmd: "validate", argv: [f.logical + "/m.json", "--args", JSON.stringify({ base: f.logical })], stub: "", seams,
  });
  equal(validate.code, 0, JSON.stringify(validate.lines));
  const [, manifest, flag, value] = engineArgs;
  equal(basename(manifest), "m.json");
  equal(flag, "--args");
  ok(same(JSON.parse(value).base, f.clonePath));
});

test("a clean repo still gets a snapshot at its head, and a later run's snapshot holds the later commit", async () => {
  const f = fixture();
  const stub = `
    import { existsSync, readFileSync } from "node:fs";
    import { join } from "node:path";
    const file = join(process.cwd(), "b.txt");
    console.log("content: " + (existsSync(file) ? readFileSync(file, "utf8") : "absent"));
    console.log("resultsDir: " + ${JSON.stringify(f.resultsDir)});
  `;
  const outLine = (lines, key) => text(lines, "out").find((l) => l.startsWith(`${key}: `)).slice(key.length + 2);

  const first = await call(f, { cmd: "run", argv: ["m.json"], stub });
  const firstSnapshot = readWslRecord(f.resultsDir).pathMap[0].snapshot;

  equal(first.code, 0, JSON.stringify(first.lines));
  equal(outLine(first.lines, "content"), "absent");
  equal(git(firstSnapshot, ["rev-parse", "HEAD"]), f.head);
  writeFileSync(join(f.logical, "b.txt"), "B");
  git(f.logical, ["add", "b.txt"]);
  git(f.logical, ["commit", "-q", "-m", "second"]);
  f.repos = [{ ...f.repos[0], head: git(f.logical, ["rev-parse", "HEAD"]) }];

  const second = await call(f, { cmd: "run", argv: ["m.json"], stub });

  equal(second.code, 0, JSON.stringify(second.lines));
  equal(outLine(second.lines, "content"), "B");
  equal(git(readWslRecord(f.resultsDir).pathMap[0].snapshot, ["rev-parse", "HEAD"]), f.repos[0].head);
  ok(!existsSync(firstSnapshot), "the first run's snapshot was left behind");
});

test("a validate run of a clean repo builds no snapshot", async () => {
  const f = fixture();
  const { code, lines } = await call(f, {
    cmd: "validate", stub: "", seams: { spawnEngine: async ({ cwd }) => { ok(same(cwd, f.clonePath)); return 0; } },
  });

  equal(code, 0, JSON.stringify(lines));
});

test("an ext4 logical path is used in place: physical is logical and nothing is cloned", async () => {
  const f = fixture({ allowedRoots: ["/home/u/code"] });
  f.repos = [{ logical: "/home/u/code/x", head: f.head, branch: null, snapshot: { diff: "", untracked: [] } }];
  const gitCalls = [];
  let seen = null;

  const lines = [];
  const code = await handleExec(
    { cmd: "run", argv: [], cwd: "/home/u/code/x", version: randomUUID(), pluginRoot: f.pluginRoot, configPath: f.configPath, sessionId: null, repos: f.repos },
    {
      emit: (l) => lines.push(l),
      toLocal,
      git: (...a) => { gitCalls.push(a); return { status: 0, stdout: "", stderr: "" }; },
      spawnEngine: async (spec) => { seen = spec.cwd; return 0; },
    }
  );

  equal(code, 0, JSON.stringify(lines));
  equal(gitCalls.length, 0);
  equal(seen, "/home/u/code/x");
  ok(!existsSync(f.clonePath));
});

test("a repo used in place is never pushed back to or pruned", async () => {
  const f = fixture();
  const leaf = `swarm/${runScopeKey(f.resultsDir)}/leaf`;
  const stub = `
    import { spawnSync } from "node:child_process";
    import { mkdirSync, writeFileSync } from "node:fs";
    const run = (...args) => { const r = spawnSync("git", args, { encoding: "utf8" }); if (r.status !== 0) throw new Error(r.stderr); };
    const physical = ${JSON.stringify(f.logical)};
    run("checkout", "-q", "-B", ${JSON.stringify(leaf)});
    run("commit", "-q", "--allow-empty", "-m", "leaf work");
    mkdirSync(${JSON.stringify(join(f.resultsDir, "trees"))}, { recursive: true });
    writeFileSync(${JSON.stringify(join(f.resultsDir, "trees", "leaf.json"))}, JSON.stringify({ name: "leaf", path: physical, branch: ${JSON.stringify(leaf)}, repo: physical, state: "ready" }));
    console.log("resultsDir: " + ${JSON.stringify(f.resultsDir)});
  `;

  const run = await call(f, { cmd: "run", argv: ["m.json"], stub, seams: { inPlace: () => true } });

  equal(run.code, 0, JSON.stringify(run.lines));
  ok(refOf(f.logical, leaf), "the stub's own commit is in the repo");
  equal(text(run.lines, "out").filter((l) => l.includes("pushed")).length, 0);
  equal(text(run.lines, "err").length, 0, JSON.stringify(run.lines));
  const rec = readWslRecord(f.resultsDir);
  deepEqual(rec.pushed, {});
  equal(rec.pathMap[0].physical, f.logical);
  ok(!existsSync(f.clonePath));

  const pruneStub = `console.log("  /somewhere/tree  0.00 GB  ${leaf}"); console.log("freed 0.00 GB across 1 worktree");`;
  const prune = await call(f, { cmd: "prune", argv: [f.resultsDir], stub: pruneStub, seams: { inPlace: () => true } });

  equal(prune.code, 0, JSON.stringify(prune.lines));
  ok(refOf(f.logical, leaf), "prune deleted a branch from the requester's own repo");
  equal(text(prune.lines, "out").filter((l) => l.includes("deleted")).length, 0);
});
