import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, match, notEqual, ok, throws } from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { SPAWN_ERROR, ensurePluginCopy, pluginIdentity, startDistroFetch, syncPluginCopy } from "../src/wsl/plugin-copy.mjs";
import { fetchStateDir } from "../src/config.mjs";
import {
  AGY_PENDING, COMPLETE, LAUNCHER, PENDING, ensureCompleting, ensureDeclining, fetchStub, fixtures,
  readPendingOrNull, rewritePending, waitFor,
} from "./helpers/plugin-copy-fixture.mjs";

// The one-object contract the default starter and every stub share.
const FETCH_ARG_KEYS = ["copy", "fetchDir", "identity", "manifest", "nodePath", "publishFallback", "publishPrimary", "stateRoot"];

test("a half plugin copy is redone", () => {
  const { src, root } = fixtures();
  const partial = join(root, "1.2.3");
  mkdirSync(partial, { recursive: true });
  writeFileSync(join(partial, "stale.txt"), "left by an interrupted copy\n");

  const { copy } = ensureCompleting(src, "1.2.3", root);

  equal(copy, partial);
  ok(existsSync(join(copy, "scripts", "swarm.mjs")));
  ok(existsSync(join(copy, COMPLETE)));
  equal(existsSync(join(copy, "stale.txt")), false);
});

test("a version that escapes the copy root is refused and nothing beside it is deleted", () => {
  const { dir, src, root } = fixtures();
  const sentinel = join(dir, "sentinel.txt");
  writeFileSync(sentinel, "keep\n");

  throws(() => ensurePluginCopy(src, "../x", root), /the plugin version must be a plain version string/);
  throws(() => ensurePluginCopy(src, "..", root), /the plugin version must be a plain version string/);

  equal(readFileSync(sentinel, "utf8"), "keep\n");
});

test("a complete copy is reused, not recopied", () => {
  const { src, root } = fixtures();
  const { copy } = ensureCompleting(src, "1.2.3", root);
  writeFileSync(join(copy, "marker-from-first-copy.txt"), "kept\n");

  const again = ensureCompleting(src, "1.2.3", root);

  equal(again.copy, copy);
  deepEqual(again.calls, []);
  equal(readFileSync(join(copy, "marker-from-first-copy.txt"), "utf8"), "kept\n");
});

test("a completed copy is never removed by a second ensurePluginCopy", () => {
  const { dir, src, root } = fixtures();
  const { copy } = ensureCompleting(src, "1.2.3", root);
  writeFileSync(join(copy, "scripts", "swarm.mjs"), "export const running = true;\n");
  const other = join(dir, "other");
  mkdirSync(other);
  writeFileSync(join(other, "package.json"), '{"version": "1.2.3"}\n');

  equal(ensureCompleting(other, "1.2.3", root).copy, copy);

  ok(existsSync(join(copy, COMPLETE)));
  equal(readFileSync(join(copy, "scripts", "swarm.mjs"), "utf8"), "export const running = true;\n");
});

test("no temp directory is left beside the copy", () => {
  const { src, root } = fixtures();
  const partial = join(root, "1.2.3");
  mkdirSync(partial, { recursive: true });
  writeFileSync(join(partial, "stale.txt"), "left by an interrupted copy\n");

  ensureCompleting(src, "1.2.3", root);
  ensureCompleting(src, "1.2.3", root);

  deepEqual(readdirSync(root), ["1.2.3"]);
});

test("a failed copy leaves no temp directory beside the copy", () => {
  const { dir, root } = fixtures();

  throws(() => ensurePluginCopy(join(dir, "missing"), "1.2.3", root));

  deepEqual(readdirSync(root), []);
});

test("pluginIdentity is the version and twelve hex digits, and an unchanged tree keeps it", () => {
  const { src } = fixtures();
  const identity = pluginIdentity(src);
  match(identity, /^1\.2\.3\+[0-9a-f]{12}$/);
  equal(pluginIdentity(src), identity);
});

test("a file whose content or mtime changes gives a new identity", () => {
  const { src } = fixtures();
  const before = pluginIdentity(src);

  writeFileSync(join(src, "scripts", "swarm.mjs"), "export const edited = true;\n");
  const edited = pluginIdentity(src);
  notEqual(edited, before);

  const later = new Date(Date.now() + 60_000);
  utimesSync(join(src, "scripts", "swarm.mjs"), later, later);
  notEqual(pluginIdentity(src), edited);
});

test(".git and node_modules changes do not move the identity", () => {
  const { src } = fixtures();
  mkdirSync(join(src, ".git", "objects"), { recursive: true });
  writeFileSync(join(src, ".git", "HEAD"), "ref: refs/heads/main\n");
  mkdirSync(join(src, "node_modules", "dep"), { recursive: true });
  writeFileSync(join(src, "node_modules", "dep", "index.js"), "module.exports = {};\n");
  const before = pluginIdentity(src);

  writeFileSync(join(src, ".git", "HEAD"), "ref: refs/heads/other\n");
  writeFileSync(join(src, ".git", "objects", "pack.idx"), "changed\n");
  writeFileSync(join(src, "node_modules", "dep", "index.js"), "module.exports = { changed: true };\n");

  equal(pluginIdentity(src), before);
});

test("ensurePluginCopy accepts the identity as its version", () => {
  const { src, root } = fixtures();
  const identity = pluginIdentity(src);

  const { copy } = ensureCompleting(src, identity, root);

  equal(copy, join(root, identity));
  ok(existsSync(join(copy, COMPLETE)));
});

// --- The generated-artifact exclusion: one list shared by identity and copy. -----------------

test("identity and copy exclude only generated artifacts and keep every committed entry point", () => {
  const { src, root } = fixtures();
  const before = pluginIdentity(src);

  // Generated artifacts: a fetched launcher, the Windows binary a host fetch may drop, the Node
  // stamp, a stage file and Rust build output.
  writeFileSync(join(src, "bin", "swarm"), "SOURCE-BINARY\n", { mode: 0o755 });
  writeFileSync(join(src, "bin", "swarm.exe"), "SOURCE-EXE\n");
  writeFileSync(join(src, "bin", ".node-version"), "22.0.0\n");
  writeFileSync(join(src, "bin", "swarm.part-deadbeef"), "half a download\n");
  mkdirSync(join(src, "rust", "target", "debug"), { recursive: true });
  writeFileSync(join(src, "rust", "target", "debug", "swarm"), "built\n");

  equal(pluginIdentity(src), before, "generated artifacts never move the identity");

  const { copy } = ensureCompleting(src, "1.2.3", root);

  // Committed entry points the distro's CLI and hooks run stay in both.
  for (const rel of ["bin/swarm.mjs", "bin/swarm-hook.sh", "bin/swarm-hook.cmd", "bin/fetch-binary.sh", "bin/fetch-binary.cmd", "bin/release.json", "scripts/swarm.mjs"]) {
    ok(existsSync(join(copy, rel)), `${rel} is copied`);
  }
  // Generated artifacts never reach the copy; the launcher there is the fetch's publish.
  equal(existsSync(join(copy, "bin", "swarm.exe")), false);
  equal(existsSync(join(copy, "bin", ".node-version")), false);
  equal(existsSync(join(copy, "bin", "swarm.part-deadbeef")), false);
  equal(existsSync(join(copy, "rust", "target")), false);
  equal(readFileSync(join(copy, "bin", "swarm"), "utf8"), "#!/bin/sh\nexit 0\n");

  // A control edit to a kept file still moves the identity.
  writeFileSync(join(src, "bin", "swarm.mjs"), "export const changed = 1;\n");
  notEqual(pluginIdentity(src), before);
});

test("a plugin-local SWARM_HOME=state subtree changes neither identity nor copy", () => {
  const saved = process.env.SWARM_HOME;
  process.env.SWARM_HOME = "state";
  try {
    const { src, root } = fixtures();
    const before = pluginIdentity(src);
    const { key } = fetchStateDir(src);
    const logDir = join(src, "state", "fetch", key);
    mkdirSync(logDir, { recursive: true });
    writeFileSync(join(logDir, "fetch.log"), "one line\n");

    equal(pluginIdentity(src), before, "a state-root write does not move the identity");

    const first = ensureCompleting(src, "1.2.3", root);
    equal(existsSync(join(first.copy, "state")), false, "the state subtree is not copied");
    equal(readdirSync(root).length, 1);

    // Repeated fetch-log writes do not mint a new copy.
    writeFileSync(join(logDir, "fetch.log"), "one line\nsecond line\n");
    const again = ensureCompleting(src, "1.2.3", root);
    equal(again.copy, first.copy);
    deepEqual(again.calls, []);
    equal(readdirSync(root).length, 1);
  } finally {
    if (saved === undefined) delete process.env.SWARM_HOME;
    else process.env.SWARM_HOME = saved;
  }
});

// --- The pending state: complete only once the fetch publishes an executable launcher. --------

test("the complete marker appears only after the fetch publishes an executable launcher", () => {
  const { src, root } = fixtures();

  const declined = ensureDeclining(src, "1.2.3", root);
  equal(existsSync(join(declined.copy, COMPLETE)), false);
  ok(existsSync(join(declined.copy, PENDING)));
  deepEqual(Object.keys(readPendingOrNull(declined.copy)).sort(), ["attempt", "fetchDir", "key", "stateRoot"]);

  // The retry the next bucket would run completes the pending copy.
  const recorded = rewritePending(declined.copy, { attempt: 0 });
  const retried = ensureCompleting(src, "1.2.3", root);
  equal(retried.copy, declined.copy);
  equal(retried.calls.length, 1);
  equal(retried.calls[0].fetchDir, recorded.fetchDir, "the retry reuses the recorded fetchDir");
  ok(existsSync(join(declined.copy, COMPLETE)));
  equal(existsSync(join(declined.copy, PENDING)), false);
});

test("the fetcher seam receives the one-object contract with explicit paths", () => {
  const { src, root } = fixtures();
  const { copy, calls } = ensureCompleting(src, "1.2.3", root);

  equal(calls.length, 1);
  const args = calls[0];
  deepEqual(Object.keys(args).sort(), FETCH_ARG_KEYS);
  equal(args.copy, copy);
  equal(args.identity, "1.2.3");
  equal(args.manifest, join(copy, "bin", "release.json"));
  equal(args.publishPrimary, join(copy, "bin", "swarm"));
  equal(args.nodePath, process.execPath, "nodePath defaults to the running Node 22");
  equal(args.stateRoot, fetchStateDir(copy).stateRoot);
  equal(args.fetchDir, fetchStateDir(copy).fetchDir);
  const key = fetchStateDir(copy).key;
  equal(args.publishFallback, join(args.stateRoot, "bin", key, "swarm"));
});

test("an explicit nodePath is what completion is handed", () => {
  const { src, root } = fixtures();
  const calls = [];
  ensurePluginCopy(src, "1.2.3", root, {
    nodePath: "/opt/node22/bin/node",
    _startFetch: fetchStub({ publish: true, calls }),
  });
  equal(calls[0].nodePath, "/opt/node22/bin/node");
});

test("a forward inside the backoff returns the pending tree untouched and starts nothing", () => {
  const { src, root } = fixtures();
  const first = ensureDeclining(src, "1.2.3", root);
  const copy = first.copy;
  writeFileSync(join(copy, "sentinel.txt"), "survives\n");
  const mtime = statSync(join(copy, "package.json")).mtimeMs;

  const second = ensureCompleting(src, "1.2.3", root);

  equal(second.copy, copy);
  deepEqual(second.calls, []);
  equal(readFileSync(join(copy, "sentinel.txt"), "utf8"), "survives\n");
  equal(statSync(join(copy, "package.json")).mtimeMs, mtime, "no cpSync replaced the tree");
  ok(existsSync(join(copy, PENDING)));
});

test("syncPluginCopy's reuse branch routes a pending copy through the shared retry", () => {
  const { src, root } = fixtures();
  const identity = pluginIdentity(src);
  const first = ensureDeclining(src, identity, root);
  writeFileSync(join(root, ".synced.json"), JSON.stringify({ [src]: { requested: identity, identity } }));
  const recorded = rewritePending(first.copy, { attempt: 0 });

  const calls = [];
  const copy = syncPluginCopy(src, identity, root, { _startFetch: fetchStub({ publish: true, calls }) });

  equal(copy, first.copy);
  equal(calls.length, 1, "exactly one retry from the reuse branch");
  equal(calls[0].fetchDir, recorded.fetchDir);
  ok(existsSync(join(copy, COMPLETE)));
});

test("a copy carrying both markers is complete and starts nothing", () => {
  const { src, root } = fixtures();
  const { copy } = ensureCompleting(src, "1.2.3", root);
  writeFileSync(join(copy, PENDING), JSON.stringify({ attempt: 0, stateRoot: "/s", fetchDir: "/s/fetch/x", key: "x" }));

  const calls = [];
  const again = ensurePluginCopy(src, "1.2.3", root, { _startFetch: fetchStub({ publish: true, calls }) });

  equal(again, copy);
  deepEqual(calls, []);
  ok(existsSync(join(copy, COMPLETE)));
});

test("a directory at the marker path is not a complete copy and is replaced", () => {
  const { src, root } = fixtures();
  const { copy } = ensureCompleting(src, "1.2.3", root);
  rmSync(join(copy, COMPLETE));
  mkdirSync(join(copy, COMPLETE));
  writeFileSync(join(copy, LAUNCHER), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  writeFileSync(join(copy, "sentinel.txt"), "not reused\n");

  const calls = [];
  const again = ensurePluginCopy(src, "1.2.3", root, { _startFetch: fetchStub({ publish: true, calls }) });

  equal(again, copy);
  equal(calls.length, 1, "a non-file marker re-enters the copy path");
  equal(existsSync(join(copy, "sentinel.txt")), false, "the corrupt tree was replaced, not reused");
  ok(statSync(join(copy, COMPLETE)).isFile(), "the completion marker is a regular file");
});

test("a marked copy whose launcher disappeared is pending and starts exactly one shared retry", () => {
  const { src, root } = fixtures();
  const { copy } = ensureCompleting(src, "1.2.3", root);
  writeFileSync(join(copy, "sentinel.txt"), "not recopied\n");
  rmSync(join(copy, LAUNCHER));

  const seen = [];
  const calls = [];
  const retried = ensurePluginCopy(src, "1.2.3", root, {
    _startFetch: fetchStub({ publish: true, calls, seenPending: seen }),
  });

  equal(retried, copy);
  equal(calls.length, 1, "exactly one retry");
  equal(seen.length, 1);
  equal(seen[0].fetchDir, calls[0].fetchDir, "the rewritten request names the retry's fetchDir");
  ok(existsSync(join(copy, LAUNCHER)));
  ok(existsSync(join(copy, COMPLETE)));
  equal(readFileSync(join(copy, "sentinel.txt"), "utf8"), "not recopied\n", "no cpSync replaced the tree");
});

// --- The default starter: absolute path, detached, stream-isolated. --------------------------

test("the default starter invokes the absolute <copy>/bin/fetch-binary.sh from an unrelated cwd", { skip: process.platform === "win32" }, async () => {
  for (const cwd of [homedir(), "/"]) {
    const { dir, src, root } = fixtures();
    const record = join(dir, "spawn-record.txt");
    const script = join(src, "bin", "fetch-binary.sh");
    writeFileSync(script, `#!/bin/sh\nprintf '%s\\n' "$0" "$@" > '${record}'\n`, { mode: 0o755 });
    chmodSync(script, 0o755);

    const saved = process.cwd();
    let copy;
    try {
      process.chdir(cwd);
      copy = ensurePluginCopy(src, "1.2.3", root);
    } finally {
      process.chdir(saved);
    }
    ok(await waitFor(() => existsSync(record)), `the detached starter ran from ${cwd}`);
    const lines = readFileSync(record, "utf8").trim().split("\n");
    const pending = JSON.parse(readFileSync(join(copy, PENDING), "utf8"));
    equal(lines[0], join(copy, "bin", "fetch-binary.sh"), "the script path is built from the copy, not the cwd");
    equal(existsSync(join(cwd, "bin", "fetch-binary.sh")), false);
    deepEqual(lines.slice(1), [
      pending.fetchDir,
      pending.stateRoot,
      join(copy, "bin", "release.json"),
      join(copy, "bin", "swarm"),
      join(pending.stateRoot, "bin", pending.key, "swarm"),
      copy,
      "1.2.3",
      process.execPath,
    ]);
  }
});

test("a failed starter spawn is reported with the fetch path the retry uses", async () => {
  const { src, root } = fixtures();
  rmSync(join(src, "bin", "fetch-binary.sh"));
  const copy = ensurePluginCopy(src, "1.2.3", root);
  const record = readPendingOrNull(copy);
  ok(record?.fetchDir, "the pending stamp records the fetch directory");
  const file = join(record.fetchDir, SPAWN_ERROR);
  ok(await waitFor(() => existsSync(file)), "the spawn error reaches its bounded record");
  const entry = JSON.parse(readFileSync(file, "utf8"));
  equal(entry.fetchDir, record.fetchDir, "the failure names the fetch path the retry will use");
  equal(entry.stateRoot, record.stateRoot);
  equal(entry.script, join(copy, "bin", "fetch-binary.sh"));
  equal(existsSync(join(record.fetchDir, "fetch.log")), false, "no untrimmable line is written to fetch.log");
});

test("a persistent starter spawn failure overwrites one bounded record", async () => {
  const { dir } = fixtures();
  const copy = join(dir, "unstartable-copy");
  mkdirSync(copy);
  const args = {
    fetchDir: join(dir, "fetch"), stateRoot: dir, copy, identity: "1.2.3",
    manifest: join(copy, "bin", "release.json"), publishPrimary: join(copy, "bin", "swarm"),
    publishFallback: join(dir, "bin", "swarm"), nodePath: process.execPath,
  };
  const failed = () => new Promise((resolve) => startDistroFetch(args).once("error", resolve));
  for (let attempt = 0; attempt < 5; attempt += 1) await failed();

  const lines = readFileSync(join(args.fetchDir, SPAWN_ERROR), "utf8").trim().split("\n");
  equal(lines.length, 1, "one overwritten record, not one line per retry");
  ok(JSON.parse(lines[0]).error.includes("fetch-spawn-failed"));
});

test("the default starter returns while the download is still running", { skip: process.platform === "win32", timeout: 20_000 }, async () => {
  const { dir, src, root } = fixtures();
  const started = join(dir, "started");
  const release = join(dir, "release");
  const finished = join(dir, "finished");
  writeFileSync(join(src, "bin", "fetch-binary.sh"), [
    "#!/bin/sh",
    `printf started > '${started}'`,
    `while [ ! -f '${release}' ]; do sleep 0.05; done`,
    `printf finished > '${finished}'`,
    "",
  ].join("\n"), { mode: 0o755 });
  chmodSync(join(src, "bin", "fetch-binary.sh"), 0o755);

  const copy = ensurePluginCopy(src, "1.2.3", root);
  ok(await waitFor(() => existsSync(started)), "the detached download started");
  equal(existsSync(finished), false, "the caller did not wait for the download");
  ok(existsSync(join(copy, PENDING)), "a still-running fetch leaves the copy pending");
  equal(existsSync(join(copy, COMPLETE)), false);

  writeFileSync(release, "go\n");
  ok(await waitFor(() => existsSync(finished)), "the fixture download completed after release");
});

// --- The Antigravity request is written before the spawn. -----------------------------------

test("agy:true writes the request before the fetch and completion runs exactly once", () => {
  const { src, root } = fixtures();
  const seen = [];
  const declined = ensurePluginCopy(src, "1.2.3", root, {
    agy: true,
    _startFetch: fetchStub({ publish: false, seenPending: seen }),
  });
  const request = JSON.parse(readFileSync(join(declined, AGY_PENDING), "utf8"));
  equal(request.identity, "1.2.3");
  equal(request.copy, declined);

  rewritePending(declined, { attempt: 0 });
  const completions = [];
  ensurePluginCopy(src, "1.2.3", root, {
    agy: true,
    _startFetch: fetchStub({ publish: true, completions }),
  });
  deepEqual(completions, [request], "exactly one completion for the pending request");
});

test("agy:false writes no request and completion runs none", () => {
  const { src, root } = fixtures();
  const calls = [];
  const completions = [];
  const created = ensurePluginCopy(src, "1.2.3", root, {
    _startFetch: fetchStub({ publish: true, calls, completions }),
  });
  equal(existsSync(join(created, AGY_PENDING)), false);
  deepEqual(completions, []);
});
