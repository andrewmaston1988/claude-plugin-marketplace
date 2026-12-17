import "./helpers/isolate-home.mjs";
import { deepEqual, equal, match, ok, rejects } from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { forward } from "../src/wsl/client.mjs";
import { gitRemoteUrl, runRemoteGit } from "../src/wsl/remote.mjs";
import { buildSnapshot } from "../src/wsl/repos.mjs";
import { PROTOCOL, startService } from "../src/wsl/service.mjs";
import { git, refOf } from "./helpers/wsl-exec-fixture.mjs";

const TOKEN = "offline-git-token";
const baseUrl = (server) => "http://127.0.0.1:" + server.address().port + "/" + PROTOCOL;

async function serve(t, cloneRoot, execImpl) {
  const server = await startService({ port: 0, readToken: () => TOKEN, version: "test", cloneRoot, execImpl });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return server;
}

test("forward pushes the dirty snapshot and fetches only this run's branches over authenticated smart HTTP", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "wsl-remote-"));
  const name = "requester with spaces";
  const requester = join(dir, name);
  mkdirSync(requester);
  git(requester, ["init", "-q"]);
  git(requester, ["commit", "-qm", "base", "--allow-empty"]);
  // The snapshot carries tracked edits only, so commit both files before dirtying them.
  const manifest = join(requester, "sweep.json");
  const data = join(requester, "data.bin");
  writeFileSync(data, Buffer.alloc(64));
  writeFileSync(manifest, JSON.stringify({ tasks: [] }));
  git(requester, ["add", "data.bin", "sweep.json"]);
  git(requester, ["commit", "-qm", "seed"]);
  const head = git(requester, ["rev-parse", "HEAD"]);
  const binary = randomBytes(128 * 1024);
  writeFileSync(data, binary);
  writeFileSync(manifest, JSON.stringify({ cwd: requester, tasks: [] }));

  const cloneRoot = join(dir, "clones");
  const view = join(dir, "view");
  const prefix = "swarm/test-run/";
  const branch = prefix + "leaf";
  let branchTip;
  const server = await serve(t, cloneRoot, async ({ repos: [repo] }, { emit }) => {
    equal(repo.head, head);
    match(repo.snapshot, /^refs\/swarm\/snapshot\//);
    equal(repo.remote.name, name);
    const clone = join(cloneRoot, name);
    buildSnapshot(clone, repo.head, repo.snapshot, view);
    deepEqual(readFileSync(join(view, "data.bin")), binary);
    equal(readFileSync(join(view, "sweep.json"), "utf8"), readFileSync(manifest, "utf8"));
    git(view, ["commit", "-qm", "leaf work", "--allow-empty"]);
    branchTip = git(view, ["rev-parse", "HEAD"]);
    git(view, ["branch", branch]);
    git(view, ["branch", "swarm/other-run/leaf"]);
    emit({ git: { logical: repo.logical, name, prefix } });
    return 0;
  });

  const errors = [];
  const output = [];
  writeFileSync(join(dir, "wsl-token"), TOKEN);
  const code = await forward("run", [manifest], {
    cfg: { wsl: { distro: "offline-test", port: server.address().port } },
    env: { ...process.env, SWARM_HOME: dir },
    resolveManifestRef: (path) => ({ path, source: "path" }),
    parseArgsFlag: () => undefined,
    out: (line) => output.push(line),
    err: (line) => errors.push(line),
    spawnImpl: () => Object.assign(new EventEmitter(), { unref() {} }),
    remoteGit: (args, opts) => runRemoteGit(["-c", "http.postBuffer=65536", ...args], opts),
  });

  equal(code, 0, JSON.stringify(errors));
  ok(branchTip);
  equal(refOf(requester, branch), branchTip);
  equal(refOf(requester, "swarm/other-run/leaf"), null);
  equal(git(requester, ["rev-parse", "HEAD"]), head);
  match(output.join("\n"), /fetched swarm\/test-run\/leaf/);
  const url = gitRemoteUrl(baseUrl(server), name);
  await rejects(runRemoteGit(["push", url, head + ":refs/heads/forbidden"], { cwd: requester, token: TOKEN, url }), /hidden ref/);
});

test("Git registration, discovery and pack requests require the bearer token", async (t) => {
  const root = join(mkdtempSync(join(tmpdir(), "wsl-remote-auth-")), "clones");
  const server = await serve(t, root, async () => 0);
  const url = gitRemoteUrl(baseUrl(server), "requester");
  for (const [suffix, method] of [
    ["", "PUT"],
    ["/info/refs?service=git-receive-pack", "GET"],
    ["/info/refs?service=git-upload-pack", "GET"],
    ["/git-receive-pack", "POST"],
    ["/git-upload-pack", "POST"],
  ]) {
    const response = await fetch(url + suffix, { method });
    equal(response.status, 401);
    await response.text();
  }
  ok(!existsSync(root));
  const response = await fetch(gitRemoteUrl(baseUrl(server), "../elsewhere"), {
    method: "PUT",
    headers: { authorization: "Bearer " + TOKEN },
    body: JSON.stringify({ logical: "C:/elsewhere" }),
  });
  equal(response.status, 400);
  await response.text();
  ok(!existsSync(root));
});
