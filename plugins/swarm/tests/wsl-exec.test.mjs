import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, match, ok } from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { handleExec } from "../src/wsl/exec.mjs";
import * as requestRepos from "../src/wsl/request-repos.mjs";
import { hostId, winToWsl } from "../src/wsl/paths.mjs";
import { EXIT_CLEAN, EXIT_DEAD, EXIT_FAILED, EXIT_TIMEOUT } from "../src/wait.mjs";
import { readWslRecord, writeWslRecord } from "../src/wsl-record.mjs";
import { runScopeKey } from "../src/worktree.mjs";
import { consumeToken, issueToken, validationKey } from "../src/validated.mjs";
import { askFixture, call, fixture, git, refOf, same, text, toLocal } from "./helpers/wsl-exec-fixture.mjs";

test("the engine child gets a staged manifest, plugin dir, session id and physical cwd", async () => {
  const f = fixture();
  let seen;
  const { code, lines } = await call(f, {
    cmd: "run", argv: ["--flag", f.logical + "/manifest.json"], sessionId: "sess-1", stub: "",
    seams: { spawnEngine: async ({ cwd, args, env }) => {
      seen = { ...env, cwd, argv: args.slice(1), firstPath: env.PATH.split(delimiter)[0] };
      equal(git(cwd, ["rev-parse", "HEAD^"]), f.head);
      equal(JSON.parse(readFileSync(args[3], "utf8")).tasks[0].id, "one");
      return 0;
    } },
  });

  equal(code, 0, JSON.stringify(lines));
  equal(seen.SWARM_PATH_MAP, undefined);
  ok(!existsSync(seen.cwd), "the preview checkout was left behind");
  equal(basename(seen.argv[2]), "manifest.json");
  ok(!existsSync(seen.argv[2]));
  equal(seen.argv[0], "run");
  equal(seen.argv[1], "--flag");
  equal(seen.CLAUDE_CODE_SESSION_ID, "sess-1");
  ok(same(seen.SWARM_HOME, dirname(f.configPath)));
  ok(existsSync(join(seen.SWARM_LEAF_PLUGIN_DIR, "scripts", "swarm.mjs")));
  ok(existsSync(seen.SWARM_CONFIG));
  equal(JSON.parse(readFileSync(seen.SWARM_CONFIG, "utf8")).wsl, null);
  equal(seen.firstPath, dirname(process.execPath));
});

test("run announces its Git remote and writes wsl.json with this host", async () => {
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
  ok(refOf(f.clonePath, leaf));
  equal(refOf(f.logical, leaf), null);
  const rec = readWslRecord(f.resultsDir);
  equal(rec.host, hostId());
  deepEqual(lines.find((message) => message.git)?.git, {
    logical: f.logical, name: basename(f.clonePath), prefix: "swarm/" + runScopeKey(f.resultsDir) + "/",
  });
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

  // Only a confirmed run records a start; a preview dispatches nothing.
  const token = issueToken(validationKey([join(f.logical, "m.json")]));
  const { code, lines } = await call(f, { cmd: "run", argv: ["m.json", "--confirm", token], stub });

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
    cmd: "run", argv: ["m.json"], cloneRoot: join(homedir(), name), stub: "",
    seams: { spawnEngine: async ({ cwd }) => { physical = git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]); return 0; } },
  });

  equal(code, 0, JSON.stringify(lines));
  ok(same(physical, realpathSync(join(target, basename(f.logical), ".git"))));
});

test("the boundary stages manifests and translates paths in arguments", async () => {
  let engineArgs;
  let engineCwd;
  const seams = { spawnEngine: async ({ args, cwd }) => { engineArgs = args.slice(1); engineCwd = cwd; return 0; } };
  const { f } = await askFixture("");
  const question = `${f.logical}/src/x.mjs is wrong, why?`;

  const ask = await call(f, { cmd: "ask", argv: [f.requesterDir, "leaf", question, "--model", f.logical], stub: "", seams });
  equal(ask.code, 0, JSON.stringify(ask.lines));
  deepEqual(engineArgs.slice(2), ["leaf", f.clonePath + join("/src", "x.mjs") + " is wrong, why?", "--model", f.logical]);

  const preview = await call(f, {
    cmd: "run", argv: [f.logical + "/m.json", "--args", JSON.stringify({ base: f.logical })], stub: "", seams,
  });
  equal(preview.code, 0, JSON.stringify(preview.lines));
  const [, manifest, flag, value] = engineArgs;
  equal(basename(manifest), "m.json");
  equal(flag, "--args");
  equal(JSON.parse(value).base, engineCwd);
});

test("each run uses a snapshot parented to the requesting checkout's current head", async () => {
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
  equal(git(firstSnapshot, ["rev-parse", "HEAD^"]), f.head);
  writeFileSync(join(f.logical, "b.txt"), "B");
  git(f.logical, ["add", "b.txt"]);
  git(f.logical, ["commit", "-q", "-m", "second"]);
  f.repos = [{ ...f.repos[0], head: git(f.logical, ["rev-parse", "HEAD"]) }];

  const second = await call(f, { cmd: "run", argv: ["m.json"], stub });

  equal(second.code, 0, JSON.stringify(second.lines));
  equal(outLine(second.lines, "content"), "B");
  equal(git(readWslRecord(f.resultsDir).pathMap[0].snapshot, ["rev-parse", "HEAD^"]), f.repos[0].head);
  ok(!existsSync(firstSnapshot), "the first run's snapshot was left behind");
});

test("an ext4 logical path is used in place: physical is logical and nothing is cloned", async () => {
  const f = fixture({ allowedRoots: ["/home/u/code"] });
  f.repos = [{ logical: "/home/u/code/x", head: f.head, branch: null, snapshot: null }];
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
  equal(text(run.lines, "err").length, 0, JSON.stringify(run.lines));
  const rec = readWslRecord(f.resultsDir);
  equal(run.lines.some((message) => message.git), false);
  equal(rec.pathMap[0].physical, f.logical);
  ok(!existsSync(f.clonePath));

  const pruneStub = `console.log("  /somewhere/tree  0.00 GB  ${leaf}"); console.log("freed 0.00 GB across 1 worktree");`;
  const prune = await call(f, { cmd: "prune", argv: [f.requesterDir], stub: pruneStub, seams: { inPlace: () => true } });

  equal(prune.code, 0, JSON.stringify(prune.lines));
  ok(refOf(f.logical, leaf), "prune deleted a branch from the requester's own repo");
});

test("a forwarded wait on a run dir with a WSL record emits its Git transfers and is not refused", async () => {
  const { f } = await askFixture("");

  const { code, lines } = await call(f, {
    cmd: "wait", argv: [f.requesterDir], stub: 'console.log("settled");', pushed: false,
  });

  equal(code, 0, JSON.stringify(lines));
  ok(text(lines, "out").includes("settled"), JSON.stringify(lines));
  deepEqual(lines.find((message) => message.git)?.git, {
    logical: f.logical, name: basename(f.clonePath), prefix: "swarm/" + runScopeKey(f.resultsDir) + "/",
  });
});

test("a forwarded wait leaves a record replaced while it runs untouched and emits transfers built from it", async () => {
  const { f } = await askFixture("");
  const replacement = join(homedir(), "clones", "replacement-clone");
  mkdirSync(replacement, { recursive: true });
  const replaced = {
    host: "replacement",
    requester: "C:\\Users\\a\\runs\\results",
    pathMap: [{ logical: f.logical, physical: replacement, head: f.head, snapshot: null }],
  };
  const stub = `
    import { writeFileSync } from "node:fs";
    import { join } from "node:path";
    writeFileSync(join(${JSON.stringify(f.resultsDir)}, "wsl.json"), JSON.stringify(${JSON.stringify(replaced)}));
    console.log("settled");
  `;

  const { code, lines } = await call(f, { cmd: "wait", argv: [f.requesterDir], stub, pushed: false });

  equal(code, 0, JSON.stringify(lines));
  deepEqual(readWslRecord(f.resultsDir), replaced);
  deepEqual(lines.find((message) => message.git)?.git, {
    logical: f.logical, name: "replacement-clone", prefix: "swarm/" + runScopeKey(f.resultsDir) + "/",
  });
});

test("a forwarded wait on a run whose engine settled with a failed leaf returns its failure and still emits transfers", async () => {
  const { f } = await askFixture("");

  const { code, lines } = await call(f, {
    cmd: "wait", argv: [f.requesterDir], stub: 'console.log("settled"); process.exitCode = 1;', pushed: false,
  });

  equal(code, EXIT_FAILED, JSON.stringify(lines));
  ok(text(lines, "out").includes("settled"), JSON.stringify(lines));
  deepEqual(lines.find((message) => message.git)?.git, {
    logical: f.logical, name: basename(f.clonePath), prefix: "swarm/" + runScopeKey(f.resultsDir) + "/",
  });
});

test("a forwarded wait on a dead or timed-out engine emits no transfers and keeps the engine's code", async () => {
  for (const engineCode of [EXIT_DEAD, EXIT_TIMEOUT]) {
    const { f } = await askFixture("");

    const { code, lines } = await call(f, {
      cmd: "wait", argv: [f.requesterDir], stub: `console.log("settled"); process.exitCode = ${engineCode};`, pushed: false,
    });

    equal(code, engineCode, JSON.stringify(lines));
    equal(lines.some((message) => message.git), false, JSON.stringify(lines));
  }
});

test("a forwarded wait whose settled record stops validating returns a transfer failure, not the engine's clean code", async () => {
  const { f } = await askFixture("");
  const stub = `
    import { writeFileSync } from "node:fs";
    import { join } from "node:path";
    writeFileSync(join(${JSON.stringify(f.resultsDir)}, "wsl.json"), JSON.stringify({
      host: ${JSON.stringify(hostId())}, requester: ${JSON.stringify(f.requesterDir)},
      pathMap: [{ logical: ${JSON.stringify(f.logical)}, physical: "/nowhere/gone", head: ${JSON.stringify(f.head)}, snapshot: null }],
    }));
    console.log("settled");
  `;

  const { code, lines } = await call(f, { cmd: "wait", argv: [f.requesterDir], stub, pushed: false });

  equal(code, EXIT_FAILED, JSON.stringify(lines));
  match(text(lines, "err").join("\n"), /refusing/);
  equal(lines.some((message) => message.git), false, JSON.stringify(lines));
});

test("a forwarded wait whose record is deleted after the engine settles keeps its clean code and emits nothing", async () => {
  const { f } = await askFixture("");
  const stub = `
    import { rmSync } from "node:fs";
    import { join } from "node:path";
    rmSync(join(${JSON.stringify(f.resultsDir)}, "wsl.json"), { force: true });
    console.log("settled");
  `;

  const { code, lines } = await call(f, { cmd: "wait", argv: [f.requesterDir], stub, pushed: false });

  equal(code, EXIT_CLEAN, JSON.stringify(lines));
  ok(text(lines, "out").includes("settled"), JSON.stringify(lines));
  equal(lines.some((message) => message.git), false, JSON.stringify(lines));
  equal(readWslRecord(f.resultsDir), null);
});

test("recordedPathMap reports an absent record distinctly so a wait can treat it as zero transfers", () => {
  const f = fixture();
  let error;
  try {
    requestRepos.recordedPathMap(f.resultsDir, "wait", { settings: {}, cfg: {}, git: () => {}, inPlace: () => false });
  } catch (e) {
    error = e;
  }

  ok(error instanceof requestRepos.NoRunRecordError, error?.message);
});

test("a forwarded wait refuses a record naming a repo outside the allowed roots", async () => {
  const f = fixture();
  mkdirSync(f.resultsDir, { recursive: true });
  writeWslRecord(f.resultsDir, {
    host: hostId(),
    requester: f.requesterDir,
    pathMap: [{ logical: join(dirname(f.base), "outside"), physical: join(homedir(), "clones", "outside"), head: f.head, snapshot: null }],
  });

  const { code, lines } = await call(f, { cmd: "wait", argv: [f.requesterDir], stub: 'console.log("settled");', pushed: false });

  equal(code, 1, JSON.stringify(lines));
  match(text(lines, "err").join("\n"), /is not under any allowedRoots entry/);
  equal(lines.some((message) => message.git), false);
  equal(text(lines, "out").includes("settled"), false, "the refused record was not used to start the engine");
});

test("a forwarded wait with no record runs on and emits no transfers", async () => {
  const f = fixture();
  const { code, lines } = await call(f, { cmd: "wait", argv: [f.requesterDir], stub: 'console.log("settled");', pushed: false });

  equal(code, 0, JSON.stringify(lines));
  ok(text(lines, "out").includes("settled"), JSON.stringify(lines));
  equal(lines.some((message) => message.git), false);
});

test("a forwarded wait given a /mnt spelling keeps the record's requester spelling", async () => {
  const { f } = await askFixture("");
  writeWslRecord(f.resultsDir, { ...readWslRecord(f.resultsDir), requester: "C:\\Users\\a\\runs\\results" });
  const spelled = winToWsl(f.requesterDir);
  const stub = `console.log(${JSON.stringify("resultsDir: " + f.resultsDir)});`;

  const { code, lines } = await call(f, { cmd: "wait", argv: [spelled], stub, pushed: false });

  equal(code, 0, JSON.stringify(lines));
  equal(text(lines, "out").includes("resultsDir: " + f.resultsDir), true, JSON.stringify(lines));
  equal(readWslRecord(f.resultsDir).requester, "C:\\Users\\a\\runs\\results");
});

test("a preview hands the engine SWARM_CONFIRM_KEY for the original authored bytes", async () => {
  const f = fixture();
  const manifest = join(f.logical, "m.json");
  let seen;
  const { code, lines } = await call(f, {
    cmd: "run", argv: ["m.json"], stub: "",
    seams: { spawnEngine: async ({ env }) => { seen = env; return 0; } },
  });

  equal(code, 0, JSON.stringify(lines));
  equal(seen.SWARM_CONFIRM_KEY, validationKey([manifest]));
  equal(seen.SWARM_CONFIRMED, undefined);
});

test("a matching --confirm is consumed on the service and the engine is told SWARM_CONFIRMED=1", async () => {
  const f = fixture();
  const manifest = join(f.logical, "m.json");
  const key = validationKey([manifest]);
  const token = issueToken(key);
  let seen;
  const { code, lines } = await call(f, {
    cmd: "run", argv: ["m.json", "--confirm", token], stub: `console.log("resultsDir: " + ${JSON.stringify(f.resultsDir)});`,
    seams: { spawnEngine: async ({ env }) => { seen = env; return 0; } },
  });

  equal(code, 0, JSON.stringify(lines));
  equal(seen.SWARM_CONFIRMED, "1");
  equal(seen.SWARM_CONFIRM_KEY, undefined);
  equal(consumeToken(key, token), false);
});

test("a mismatched --confirm reprints a confirm line and does not spawn the engine", async () => {
  const f = fixture();
  const manifest = join(f.logical, "m.json");
  const key = validationKey([manifest]);
  const token = issueToken(key);
  let spawned = 0;
  const { code, lines } = await call(f, {
    cmd: "run", argv: ["m.json", "--confirm", "not-the-token"], stub: 'console.log("must not run");',
    seams: { spawnEngine: async () => { spawned++; return 0; } },
  });

  equal(code, 1);
  equal(spawned, 0);
  const line = text(lines, "out").find((l) => l.startsWith("confirm: "));
  match(line, /^confirm: swarm run m.json --confirm [0-9a-f]{12}$/);
  const next = line.slice("confirm: swarm run m.json --confirm ".length);
  equal(consumeToken(key, token), false);
  equal(consumeToken(key, next), true);
});

test("row 1 handleExec delegates before preparing the request's repositories", async () => {
  const f = fixture();
  const { code, lines } = await call(f, {
    cmd: "run", argv: ["m.json"], stub: "", pushed: false,
    seams: {
      delegate: async () => 7,
      git: () => { throw new Error("the old handler touched Git"); },
    },
  });

  deepEqual({ code, lines }, { code: 7, lines: [] });
});

test("row 17 a worker with a closed stdout still writes the completed run record", {
  timeout: 10000,
}, async (t) => {
  const f = fixture();
  mkdirSync(f.resultsDir, { recursive: true });
  const entry = new URL("../src/wsl/exec.mjs", import.meta.url);
  const script = `
    import { once } from "node:events";
    import { workerMain } from ${JSON.stringify(entry.href)};
    await workerMain({
      toLocal: (path) => path,
      spawnEngine: async (_spec, onLine) => {
        const resume = once(process, "message");
        process.send("engine started");
        await resume;
        onLine("out", "still working");
        await new Promise((resolve) => setTimeout(resolve, 100));
        onLine("out", ${JSON.stringify("resultsDir: " + f.resultsDir)});
        return 0;
      },
    });
    process.disconnect();
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    stdio: ["pipe", "pipe", "pipe", "ipc"],
  });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  });
  const closed = once(child, "close");
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  child.on("message", () => {
    child.stdout.once("close", () => child.send("stdout closed"));
    child.stdout.destroy();
  });
  child.stdin.end(JSON.stringify({
    cmd: "run", argv: [], cwd: f.logical, pluginRoot: f.pluginRoot, repos: [],
  }));
  const [status] = await closed;

  deepEqual({ status, host: readWslRecord(f.resultsDir)?.host ?? null },
    { status: 0, host: hostId() }, stderr);
});
