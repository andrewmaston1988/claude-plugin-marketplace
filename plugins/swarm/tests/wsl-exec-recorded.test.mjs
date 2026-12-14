import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, match, ok } from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostId } from "../src/wsl/paths.mjs";
import { readWslRecord, writeWslRecord } from "../src/wsl-record.mjs";
import { runScopeKey } from "../src/worktree.mjs";
import { call, fixture, git, refOf, text } from "./helpers/wsl-exec-fixture.mjs";

async function refusedRecorded(f, entry, refusal, seams = {}) {
  writeWslRecord(f.resultsDir, { host: hostId(), pathMap: [entry], pushed: {}, failures: [] });

  for (const cmd of ["prune", "ask"]) {
    const argv = cmd === "ask" ? [f.requesterDir, "leaf", "why?"] : [f.requesterDir];
    const { code, lines } = await call(f, { cmd, argv, stub: 'console.log("must not run");', seams });

    equal(code, 1, `${cmd} ${refusal}`);
    match(text(lines, "err").join("\n"), refusal, `${cmd} ${refusal}`);
    equal(text(lines, "out").length, 0, `${cmd} ${refusal}`);
  }
}

test("prune drops service snapshots and leaves requester branches for core prune", async () => {
  const f = fixture();
  const leaf = `swarm/${runScopeKey(f.resultsDir)}/leaf`;
  const runStub = `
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
  const first = await call(f, { cmd: "run", argv: ["m.json"], stub: runStub });
  equal(first.code, 0, JSON.stringify(first.lines));
  const tip = refOf(f.clonePath, leaf);
  ok(tip);
  git(f.logical, ["fetch", f.clonePath, "refs/heads/" + leaf + ":refs/heads/" + leaf]);
  const earlier = readWslRecord(f.resultsDir).pathMap[0].snapshot;
  const resumed = await call(f, {
    cmd: "run", argv: ["m.json"], stub: `console.log("resultsDir: " + ${JSON.stringify(f.resultsDir)});`,
  });
  equal(resumed.code, 0, JSON.stringify(resumed.lines));
  ok(existsSync(earlier), "the recorded leaf still uses the earlier snapshot");
  equal(text(resumed.lines, "err").length, 0, JSON.stringify(resumed.lines));

  const pruneStub = `console.log("  /somewhere/tree  0.00 GB  ${leaf}"); console.log("freed 0.00 GB across 1 worktree");`;
  const { code, lines } = await call(f, { cmd: "prune", argv: [f.requesterDir], stub: pruneStub });

  equal(code, 0, JSON.stringify(lines));
  equal(refOf(f.logical, leaf), tip);
  equal(lines.some((message) => message.git), false);
  equal(existsSync(earlier), false);
});

test("a recorded path map entry outside allowedRoots or with a bad head is refused before any sync", async () => {
  const f = fixture();
  const elsewhere = mkdtempSync(join(tmpdir(), "swarm-wsl-exec-roots-"));
  const entries = {
    "not under any allowedRoots entry": { logical: join(elsewhere, "app").replace(/\\/g, "/"), physical: join(elsewhere, "clone"), head: f.head, snapshot: null },
    "40-character lowercase hex": { logical: f.logical, physical: join(elsewhere, "clone"), head: "--upload-pack=x", snapshot: null },
  };

  for (const [refusal, entry] of Object.entries(entries)) {
    writeWslRecord(f.resultsDir, { host: hostId(), pathMap: [entry], pushed: {}, failures: [] });

    for (const cmd of ["prune", "ask"]) {
      const argv = cmd === "ask" ? [f.requesterDir, "leaf", "why?"] : [f.requesterDir];
      const { code, lines } = await call(f, { cmd, argv, stub: 'console.log("must not run");' });

      equal(code, 1, `${cmd} ${refusal}`);
      match(text(lines, "err").join("\n"), new RegExp(refusal), `${cmd} ${refusal}`);
      equal(text(lines, "out").length, 0, `${cmd} ${refusal}`);
    }
  }
});

test("a recorded in-place entry that names a snapshot is refused and the worktree it names survives", async () => {
  const f = fixture();
  const worktree = join(f.base, "repos", "linked").replace(/\\/g, "/");
  git(f.logical, ["worktree", "add", "-q", "--detach", worktree]);

  await refusedRecorded(f, { logical: f.logical, physical: f.logical, head: f.head, snapshot: worktree }, /a repo used in place has no snapshot/, { inPlace: () => true });

  ok(existsSync(worktree));
});

test("a recorded in-place entry is refused when the requester's repo is not on the distro's own filesystem", async () => {
  const f = fixture();

  await refusedRecorded(f, { logical: f.logical, physical: f.logical, head: f.head, snapshot: null }, /not a clone/);
});

test("a recorded physical path outside cloneRoot is refused", async () => {
  const f = fixture();
  const elsewhere = mkdtempSync(join(tmpdir(), "swarm-wsl-exec-physical-"));

  await refusedRecorded(f, { logical: f.logical, physical: elsewhere, head: f.head, snapshot: null }, /recorded physical path .* is not under/);
});

test("a recorded physical path that cannot be resolved is refused", async () => {
  const f = fixture();
  const first = await call(f, { cmd: "run", argv: ["m.json"], stub: 'console.log("ok");' });
  equal(first.code, 0, JSON.stringify(first.lines));

  await refusedRecorded(f, { logical: f.logical, physical: join(f.clonePath, "missing"), head: f.head, snapshot: null }, /recorded physical path .* cannot be resolved/);
});

test("a recorded snapshot outside the service snapshot directory is refused", async () => {
  const f = fixture();
  const first = await call(f, { cmd: "run", argv: ["m.json"], stub: 'console.log("ok");' });
  equal(first.code, 0, JSON.stringify(first.lines));
  const elsewhere = join(mkdtempSync(join(tmpdir(), "swarm-wsl-exec-snapshot-")), "tree");
  mkdirSync(elsewhere);

  await refusedRecorded(f, { logical: f.logical, physical: f.clonePath, head: f.head, snapshot: elsewhere }, /recorded snapshot .* is not under/);

  ok(existsSync(elsewhere));
});

test("a run into a results dir whose earlier record names a snapshot outside the service snapshot directory leaves that worktree in place", async () => {
  const f = fixture();
  const first = await call(f, { cmd: "run", argv: ["m.json"], stub: 'console.log("ok");' });
  equal(first.code, 0, JSON.stringify(first.lines));
  const elsewhere = join(mkdtempSync(join(tmpdir(), "swarm-wsl-exec-previous-")), "tree");
  git(f.clonePath, ["worktree", "add", "-q", "--detach", elsewhere, f.head]);
  writeWslRecord(f.resultsDir, { host: hostId(), pathMap: [{ logical: f.logical, physical: f.clonePath, head: f.head, snapshot: elsewhere }], pushed: {}, failures: [] });

  const { code, lines } = await call(f, { cmd: "run", argv: ["m.json"], stub: `console.log("resultsDir: " + ${JSON.stringify(f.resultsDir)});` });

  equal(code, 0, JSON.stringify(lines));
  match(text(lines, "err").join("\n"), /recorded snapshot .* is not under .*; its snapshot is left in place/);
  ok(existsSync(elsewhere));
});

test("a prune of a live run is refused before any clone is synced, and leaves its record alone", async () => {
  const f = fixture();
  const rec = { host: hostId(), pathMap: [{ logical: f.logical, physical: f.clonePath, head: f.head, snapshot: null }], pushed: { "swarm/x/a": "abc" }, failures: [] };
  writeWslRecord(f.resultsDir, rec);
  writeFileSync(join(f.resultsDir, "run.log"), JSON.stringify({ ts: new Date().toISOString(), event: "run-start", tasks: [] }) + "\n");
  writeFileSync(join(f.resultsDir, "heartbeat"), `${new Date().toISOString()} ${process.pid}\n`);
  let spawned = 0;
  const { code, lines } = await call(f, { cmd: "prune", argv: [f.requesterDir], live: true, stub: 'console.log("must not run");', seams: { spawnEngine: async () => { spawned++; return 0; } } });

  equal(code, 1, JSON.stringify(lines));
  match(text(lines, "err").join("\n"), /live — swarm stop it first/);
  equal(spawned, 0);
  equal(existsSync(f.clonePath), false, "the clone was made or synced for a refused prune");
  deepEqual(readWslRecord(f.resultsDir), rec);
});

test("a prune the engine fails leaves the run's snapshots in place", async () => {
  const f = fixture();
  const runStub = `
    console.log("resultsDir: " + ${JSON.stringify(f.resultsDir)});
  `;
  const run = await call(f, { cmd: "run", argv: ["m.json"], stub: runStub });
  equal(run.code, 0, JSON.stringify(run.lines));
  const snapshot = readWslRecord(f.resultsDir).pathMap[0].snapshot;
  ok(existsSync(snapshot));

  const pruned = await call(f, { cmd: "prune", argv: [f.requesterDir], stub: "process.exit(1);" });

  equal(pruned.code, 1, JSON.stringify(pruned.lines));
  ok(existsSync(snapshot), "a failed prune removed the snapshot");
  equal(readWslRecord(f.resultsDir).pathMap[0].snapshot, snapshot);
});
