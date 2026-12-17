// Release verifier rows: `assets` proves a tag's URLs serve exactly the built bytes;
// `ref` proves a fresh clone of the consumer-facing ref names the tag and carries its
// manifest commit. Both drive the real CLI against a bare origin and a local HTTP
// server, so redirects, HTTP errors and git history are exercised rather than mocked.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { join } from "node:path";
import { sha256 } from "./release-contract.mjs";
import { ASSETS, MARKETPLACE, ROOT, git, makeRepo, push, runNode, tmpDir, write } from "./release-fixtures.mjs";

const VERIFIER = join(ROOT, "scripts", "verify-swarm-release.mjs");

const TAG = "v9.9.9";

const run = (args, cwd = ROOT) => runNode(VERIFIER, args, cwd);

// ---- assets fixture ---------------------------------------------------------
// `dist/` holds the locally built bytes; the server stands in for the tag's
// release URLs. Every asset body is distinct so a cross-wired digest fails.

function makeDist(t) {
  const dist = tmpDir(t, "swarm-dist-");
  const files = new Map();
  ASSETS.forEach((name, i) => {
    const body = Buffer.from(`locally built ${name} #${i}\n`);
    files.set(name, body);
    write(join(dist, name), body);
  });
  return { dist, files };
}

const sumsText = (files, lines = ASSETS.map((n) => `${sha256(files.get(n))}  ${n}`)) =>
  `${lines.join("\n")}\n`;

async function serve(t, opts) {
  const {
    files,
    sumsBody,
    redirect = false,
    bodyFor = new Map(),
    httpStatus = new Map(),
    truncate = new Set(),
  } = opts;
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(req.url);
    const name = decodeURIComponent(req.url.split("/").pop());
    if (redirect && !req.url.startsWith("/payload/")) {
      res.writeHead(302, { location: `/payload/${encodeURIComponent(name)}` });
      return res.end();
    }
    const status = httpStatus.get(name);
    if (status) {
      res.writeHead(status);
      return res.end("error");
    }
    if (name === "SHA256SUMS") {
      if (sumsBody === undefined) {
        res.writeHead(404);
        return res.end("missing");
      }
      res.writeHead(200);
      return res.end(sumsBody);
    }
    if (!files.has(name) && !bodyFor.has(name)) {
      res.writeHead(404);
      return res.end("missing");
    }
    let body = bodyFor.has(name) ? bodyFor.get(name) : files.get(name);
    if (truncate.has(name)) body = body.subarray(0, Math.max(0, body.length - 3));
    res.writeHead(200);
    res.end(body);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections?.();
    server.close();
  });
  const { port } = server.address();
  return { base: `http://127.0.0.1:${port}/releases/download`, requests };
}

async function assetsFailure(t, tweak, pattern) {
  const { dist, files } = makeDist(t);
  const { base } = await serve(t, { files, sumsBody: sumsText(files), ...tweak(files) });
  const r = await run(["assets", "--tag", TAG, "--dist", dist, "--base-url", base]);
  assert.notEqual(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stderr, pattern);
}

// ---- assets checkpoint -----------------------------------------------------

test("assets passes when the tag serves the five built assets and SHA256SUMS", async (t) => {
  const { dist, files } = makeDist(t);
  const { base } = await serve(t, { files, sumsBody: sumsText(files) });
  const r = await run(["assets", "--tag", TAG, "--dist", dist, "--base-url", base]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /5 assets \+ SHA256SUMS/);
});

test("assets follows a 302 redirect for every download", async (t) => {
  const { dist, files } = makeDist(t);
  const { base, requests } = await serve(t, { files, sumsBody: sumsText(files), redirect: true });
  const r = await run(["assets", "--tag", TAG, "--dist", dist, "--base-url", base]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(requests.some((u) => u.startsWith("/payload/")), requests.join(", "));
});

test("assets fails on a partial upload", async (t) => {
  await assetsFailure(
    t,
    (files) => {
      const served = new Map(files);
      served.delete("swarm-darwin-arm64");
      return { files: served };
    },
    /swarm-darwin-arm64/,
  );
});

test("assets fails when SHA256SUMS is missing", async (t) => {
  await assetsFailure(t, () => ({ sumsBody: undefined }), /SHA256SUMS/);
});

test("assets fails when an asset is truncated and its digest mismatches", async (t) => {
  await assetsFailure(t, () => ({ truncate: new Set(["swarm-linux-x64"]) }), /swarm-linux-x64.*digest|digest.*swarm-linux-x64/);
});

test("assets fails when an asset body is empty", async (t) => {
  await assetsFailure(
    t,
    () => ({ bodyFor: new Map([["swarm-windows-x64.exe", Buffer.alloc(0)]]) }),
    /empty|swarm-windows-x64/,
  );
});

test("assets fails when SHA256SUMS lists an asset the workflow does not build", async (t) => {
  await assetsFailure(
    t,
    (files) => ({ sumsBody: `${sumsText(files)}${"0".repeat(64)}  swarm-windows-arm64.exe\n` }),
    /unexpected.*swarm-windows-arm64\.exe/,
  );
});

test("assets fails when SHA256SUMS names the wrong digest for an asset", async (t) => {
  await assetsFailure(
    t,
    (files) => {
      const lines = ASSETS.map((n) => `${sha256(files.get(n))}  ${n}`);
      const i = lines.findIndex((line) => line.endsWith("swarm-linux-arm64"));
      lines[i] = `${"1".repeat(64)}  swarm-linux-arm64`;
      return { sumsBody: `${lines.join("\n")}\n` };
    },
    /SHA256SUMS|swarm-linux-arm64/,
  );
});

test("assets fails when the uploaded SHA256SUMS differs from the locally built one", async (t) => {
  const { dist, files } = makeDist(t);
  write(join(dist, "SHA256SUMS"), sumsText(files));
  const reversed = [...ASSETS].reverse().map((n) => `${sha256(files.get(n))}  ${n}`);
  const { base } = await serve(t, { files, sumsBody: `${reversed.join("\n")}\n` });
  const r = await run(["assets", "--tag", TAG, "--dist", dist, "--base-url", base]);
  assert.notEqual(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stderr, /SHA256SUMS.*digest|digest.*SHA256SUMS/);
});

// ---- ref checkpoint ---------------------------------------------------------
// A real bare origin stands in for the marketplace remote. The verifier clones
// it fresh, so a commit that exists only in the seed cannot be read.

function commitManifest(seed, tag, message) {
  write(join(seed, ".claude-plugin", "marketplace.json"), MARKETPLACE);
  write(join(seed, "plugins", "swarm", "bin", "release.json"), `${JSON.stringify({ tag })}\n`);
  git(seed, "add", "-A");
  git(seed, "commit", "-qm", message);
}

const refVerifier = (origin, ...args) => run(["ref", ...args, "--origin", origin]);

test("ref passes when a fresh clone's ref names the tag and carries its manifest commit", async (t) => {
  const { origin, seed } = makeRepo(t, "swarm-origin-");
  commitManifest(seed, "v1.0.0", "release v1.0.0");
  git(seed, "tag", "v1.0.0");
  commitManifest(seed, "v1.1.0", "release v1.1.0");
  git(seed, "tag", "v1.1.0");
  push(seed, "master", "--tags");
  const r = await refVerifier(origin, "--tag", "v1.1.0", "--ref", "master");
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /master serves plugins\/swarm\/bin\/release\.json naming v1\.1\.0/);
});

test("ref fails when the manifest commit exists only locally", async (t) => {
  const { origin, seed } = makeRepo(t, "swarm-origin-");
  commitManifest(seed, "v1.0.0", "release v1.0.0");
  git(seed, "tag", "v1.0.0");
  push(seed, "master", "--tags");
  commitManifest(seed, "v1.1.0", "release v1.1.0");
  git(seed, "tag", "v1.1.0"); // deliberately not pushed
  const r = await refVerifier(origin, "--tag", "v1.1.0", "--ref", "master");
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /v1\.1\.0/);
});

test("ref fails when the ref's manifest names a different tag", async (t) => {
  const { origin, seed } = makeRepo(t, "swarm-origin-");
  commitManifest(seed, "v1.0.0", "release v1.0.0");
  git(seed, "tag", "v1.0.0");
  push(seed, "master", "--tags");
  const r = await refVerifier(origin, "--tag", "v2.0.0", "--ref", "master");
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /v2\.0\.0/);
});

test("ref fails when the tag is one commit before the manifest", async (t) => {
  const { origin, seed } = makeRepo(t, "swarm-origin-");
  write(join(seed, ".claude-plugin", "marketplace.json"), MARKETPLACE);
  write(join(seed, "README.md"), "base\n");
  git(seed, "add", "-A");
  git(seed, "commit", "-qm", "base without a manifest");
  git(seed, "tag", "v1.1.0");
  commitManifest(seed, "v1.1.0", "add the manifest");
  push(seed, "master", "--tags");
  const r = await refVerifier(origin, "--tag", "v1.1.0", "--ref", "master");
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /does not carry|release\.json/);
});

test("ref fails when the tag points one revision before the ref's manifest commit", async (t) => {
  const { origin, seed } = makeRepo(t, "swarm-origin-");
  commitManifest(seed, "v1.1.0", "release v1.1.0");
  git(seed, "tag", "v1.1.0");
  // Same parsed tag, different bytes: the path gets a newer commit, so the tag
  // no longer names the commit the ref advertises.
  write(join(seed, "plugins", "swarm", "bin", "release.json"), '{ "tag": "v1.1.0" }\n');
  git(seed, "add", "-A");
  git(seed, "commit", "-qm", "reformat the manifest");
  push(seed, "master", "--tags");
  const r = await refVerifier(origin, "--tag", "v1.1.0", "--ref", "master");
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /points at|last changed/);
});

// `--repo` must bind the check to the repository the installed fetchers request. The origin
// URL is a GitHub fork URL rewritten to the fixture's bare origin, so the clone stays local
// while the verifier still reads the configured repository.
function forkEnv(origin) {
  return {
    ...process.env,
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `url.${origin}.insteadOf`,
    GIT_CONFIG_VALUE_0: "https://github.com/fork/other.git",
  };
}

async function forkRepo(t) {
  const { origin, seed } = makeRepo(t, "swarm-origin-fork-");
  commitManifest(seed, "v1.1.0", "release v1.1.0");
  git(seed, "tag", "v1.1.0");
  push(seed, "master", "--tags");
  return { origin, seed };
}

test("ref rejects an origin that is not the named repository", async (t) => {
  const { origin } = await forkRepo(t);
  const r = await runNode(VERIFIER, ["ref", "--tag", "v1.1.0", "--ref", "master", "--repo",
    "andrewmaston1988/claude-plugin-marketplace", "--origin", "https://github.com/fork/other.git"],
  ROOT, forkEnv(origin));
  assert.notEqual(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stderr, /fork\/other|expected/);
});

test("ref passes when the origin names the same repository", async (t) => {
  const { origin } = await forkRepo(t);
  const r = await runNode(VERIFIER, ["ref", "--tag", "v1.1.0", "--ref", "master", "--repo", "fork/other",
    "--origin", "https://github.com/fork/other.git"], ROOT, forkEnv(origin));
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test("ref reads the swarm source from the clone's marketplace.json", async (t) => {
  const { origin, seed } = makeRepo(t, "swarm-origin-");
  const marketplace = `${JSON.stringify(
    { name: "fixture", plugins: [{ name: "swarm", source: "./plugins/renamed-swarm" }] },
    null,
    2,
  )}\n`;
  write(join(seed, ".claude-plugin", "marketplace.json"), marketplace);
  write(join(seed, "plugins", "renamed-swarm", "bin", "release.json"), '{"tag":"v3.0.0"}\n');
  git(seed, "add", "-A");
  git(seed, "commit", "-qm", "release v3.0.0");
  git(seed, "tag", "v3.0.0");
  push(seed, "master", "--tags");
  const r = await refVerifier(origin, "--tag", "v3.0.0", "--ref", "master");
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /plugins\/renamed-swarm\/bin\/release\.json/);
});
