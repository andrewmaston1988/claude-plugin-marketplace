// The production release sequence: scripts/release-swarm.mjs driven through its fixture
// seams against a bare origin, so a reordered or unguarded checkpoint fails here rather
// than only in the workflow YAML.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { chmodSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { sha256 as digest } from "./release-contract.mjs";
import { ASSETS as BUILD_ASSETS, DEFAULT_REPO, repositorySlug } from "./release-swarm.mjs";
import { ASSETS, MARKETPLACE, ROOT, git, makeRepo, push, runNode, tmpDir, write } from "./release-fixtures.mjs";

const VERIFIER = join(ROOT, "scripts", "verify-swarm-release.mjs");
const RELEASE = join(ROOT, "scripts", "release-swarm.mjs");

// ---- production release sequence --------------------------------------------
// scripts/release-swarm.mjs owns the ordered steps and lives in another lane,
// so these cases skip until the fold brings it in. When present they drive the
// production script through its documented fixture seams, so a reordered or
// unguarded sequence fails here rather than only in the YAML.

const SEQUENCE_SKIP = existsSync(RELEASE)
  ? false
  : "scripts/release-swarm.mjs is owned by the release-sequence lane";
const VERIFY_CMD = `${JSON.stringify(process.execPath)} ${JSON.stringify(VERIFIER)}`;
const BUILD_CMD = 'printf "%s\\n" "$SWARM_RELEASE_ASSET" > "$SWARM_RELEASE_OUTPUT"';

function makeReleaseRepo(t) {
  const repo = makeRepo(t, "swarm-seq-");
  write(join(repo.seed, ".claude-plugin", "marketplace.json"), MARKETPLACE);
  write(
    join(repo.seed, "plugins", "swarm", ".claude-plugin", "plugin.json"),
    '{"name":"swarm","repository":"https://github.com/andrewmaston1988/claude-plugin-marketplace"}',
  );
  write(join(repo.seed, "plugins", "swarm", "bin", "release.json"), '{"tag":"v1.0.0"}');
  git(repo.seed, "add", "-A");
  git(repo.seed, "commit", "-qm", "release v1.0.0");
  git(repo.seed, "tag", "v1.0.0");
  push(repo.seed, "master", "--tags");
  return repo;
}

// The server reads the upload directory on each request, so a partial or
// tampered upload is observed exactly as the verifier would see it.
async function serveDir(t, dir) {
  const server = createServer((req, res) => {
    const name = decodeURIComponent(req.url.split("/").pop());
    let body;
    try {
      body = readFileSync(join(dir, name));
    } catch {
      res.writeHead(404);
      return res.end("missing");
    }
    res.writeHead(200);
    res.end(body);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections?.();
    server.close();
  });
  const { port } = server.address();
  return `http://127.0.0.1:${port}/releases/download`;
}

function uploadCmd(dest, { omit = null, skip = null, replace = null } = {}) {
  return [
    `mkdir -p ${JSON.stringify(dest)}`,
    `printf '%s\\n' "$SWARM_RELEASE_FILES" | while IFS= read -r f; do`,
    `  b=$(basename "$f")`,
    omit ? `  [ "$b" = ${JSON.stringify(omit)} ] && continue` : "",
    skip ? `  [ "$b" = ${JSON.stringify(skip)} ] && continue` : "",
    replace
      ? `  if [ "$b" = ${JSON.stringify(replace)} ]; then printf tampered > ${JSON.stringify(dest)}/"$b"; continue; fi`
      : "",
    `  cp "$f" ${JSON.stringify(dest)}/"$b"`,
    `done`,
  ]
    .filter(Boolean)
    .join("\n");
}

function sequenceArgs({ seed, dist, base }) {
  return [
    "--tag", "v1.1.0", "--ref", "master", "--root", seed, "--dist", dist,
    "--remote", "origin", "--repo", "andrewmaston1988/claude-plugin-marketplace",
    "--download-base", base, "--build-cmd", BUILD_CMD, "--verify-cmd", VERIFY_CMD,
  ];
}

test("release sequence advances the ref only after the assets pass", { skip: SEQUENCE_SKIP }, async (t) => {
  const { seed, origin } = makeReleaseRepo(t);
  const before = git(origin, "rev-parse", "master");
  const served = tmpDir(t, "swarm-served-");
  const dist = join(tmpDir(t, "swarm-seqdist-"), "dist");
  const base = await serveDir(t, served);
  const r = await runNode(RELEASE, [...sequenceArgs({ seed, dist, base }), "--upload-dir", served], seed);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const after = git(origin, "rev-parse", "master");
  assert.notEqual(after, before, "the ref must advance on a good release");
  assert.equal(git(origin, "rev-parse", "v1.1.0^{commit}"), after);
  assert.equal(JSON.parse(git(origin, "show", "master:plugins/swarm/bin/release.json")).tag, "v1.1.0");
});

// Releasing a tag the checked-out tree already names writes no new manifest commit. The
// tag must still point at the commit that last changed the manifest, or the verifier's
// `manifestCommit === tagCommit` check fails after the consumer ref has already moved.
test("release sequence tags the manifest commit when the manifest already names the tag", { skip: SEQUENCE_SKIP }, async (t) => {
  const repo = makeRepo(t, "swarm-seq-noop-");
  write(join(repo.seed, ".claude-plugin", "marketplace.json"), MARKETPLACE);
  write(
    join(repo.seed, "plugins", "swarm", ".claude-plugin", "plugin.json"),
    '{"name":"swarm","repository":"https://github.com/andrewmaston1988/claude-plugin-marketplace"}',
  );
  write(join(repo.seed, "plugins", "swarm", "bin", "release.json"), '{"tag":"v1.1.0"}');
  git(repo.seed, "add", "-A");
  git(repo.seed, "commit", "-qm", "release v1.1.0");
  const manifestCommit = git(repo.seed, "rev-parse", "HEAD");
  // A later commit that does not touch the manifest makes HEAD differ from the commit
  // the verifier derives with `rev-list -1 HEAD -- <manifest>`.
  write(join(repo.seed, "README.md"), "later work\n");
  git(repo.seed, "add", "-A");
  git(repo.seed, "commit", "-qm", "later work");
  const head = git(repo.seed, "rev-parse", "HEAD");
  push(repo.seed, "master");

  const served = tmpDir(t, "swarm-served-");
  const dist = join(tmpDir(t, "swarm-seqdist-"), "dist");
  const base = await serveDir(t, served);
  const r = await runNode(RELEASE, [...sequenceArgs({ seed: repo.seed, dist, base }), "--upload-dir", served], repo.seed);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(git(repo.origin, "rev-parse", "v1.1.0^{commit}"), manifestCommit, "the tag names the manifest commit");
  assert.equal(git(repo.origin, "rev-parse", "master"), head, "the ref is unchanged when it already serves the release");
});

for (const [label, options] of [
  ["a partial upload", { omit: "swarm-darwin-arm64" }],
  ["a missing SHA256SUMS", { skip: "SHA256SUMS" }],
  ["a tampered asset", { replace: "swarm-linux-x64" }],
]) {
  test(`release sequence refuses ${label} before the ref moves`, { skip: SEQUENCE_SKIP }, async (t) => {
    const { seed, origin } = makeReleaseRepo(t);
    const before = git(origin, "rev-parse", "master");
    const served = tmpDir(t, "swarm-served-");
    const dist = join(tmpDir(t, "swarm-seqdist-"), "dist");
    const base = await serveDir(t, served);
    const args = [...sequenceArgs({ seed, dist, base }), "--upload-cmd", uploadCmd(served, options)];
    const r = await runNode(RELEASE, args, seed);
    assert.notEqual(r.status, 0);
    assert.equal(git(origin, "rev-parse", "master"), before, "the ref must not move");
    // The tag was pushed before the asset check, as the fixed order requires.
    assert.match(git(origin, "tag", "--list", "v1.1.0"), /v1\.1\.0/);
  });
}

test("release sequence leaves an unreferenced release when the ref push fails", { skip: SEQUENCE_SKIP }, async (t) => {
  const { seed, origin } = makeReleaseRepo(t);
  const before = git(origin, "rev-parse", "master");
  const hook = join(origin, "hooks", "pre-receive");
  write(
    hook,
    '#!/bin/sh\nwhile read old new ref; do\n  case "$ref" in refs/heads/*) echo "ref updates blocked" >&2; exit 1;; esac\ndone\nexit 0\n',
  );
  chmodSync(hook, 0o755);
  const served = tmpDir(t, "swarm-served-");
  const dist = join(tmpDir(t, "swarm-seqdist-"), "dist");
  const base = await serveDir(t, served);
  const r = await runNode(RELEASE, [...sequenceArgs({ seed, dist, base }), "--upload-dir", served], seed);
  assert.notEqual(r.status, 0);
  assert.equal(git(origin, "rev-parse", "master"), before, "the ref must be unchanged");
  const tagCommit = git(origin, "rev-parse", "v1.1.0^{commit}");
  assert.notEqual(tagCommit, before, "the tagged release exists but is unreferenced");
  assert.equal(JSON.parse(git(origin, "show", "v1.1.0:plugins/swarm/bin/release.json")).tag, "v1.1.0");
});

// The workflow builds the five targets on the runners that can produce them and hands the
// bytes to the release job. No single stock runner can build all five: the darwin triples
// need macOS, and the windows/arm64 linux triples need their cross linkers.
test("the release workflow provisions a builder for every target it ships", () => {
  const workflow = readFileSync(join(ROOT, ".github/workflows/swarm-release.yml"), "utf8");
  for (const [asset, target] of BUILD_ASSETS) {
    assert.ok(workflow.includes(target), `the workflow never builds ${target} (${asset})`);
  }
  assert.match(workflow, /macos-latest/, "the darwin targets need a macOS runner");
  assert.match(workflow, /gcc-aarch64-linux-gnu/, "the aarch64 linux target needs its cross linker");
  assert.match(workflow, /gcc-mingw-w64/, "the windows-gnu target needs its mingw linker");
  assert.match(workflow, /--assets-dir/, "the release job consumes the prebuilt assets");
});

// The workflow splits the sequence the way production does: prepare resolves and pushes the
// tag commit, the build matrix checks out that commit, and finish attaches only artifacts that
// identify it. A prebuilt file without provenance for the resolved commit is a different tree.
const sha256 = (file) => digest(readFileSync(file));

function writePrebuilt(dir, { commit, digests } = {}) {
  const recorded = digests ?? Object.fromEntries(ASSETS.map((name) => [name, sha256(join(dir, name))]));
  write(join(dir, "provenance-ubuntu-latest.json"), `${JSON.stringify({ commit, assets: recorded })}\n`);
}

function prebuiltDir(t, names = ASSETS) {
  const dir = tmpDir(t, "swarm-prebuilt-");
  for (const name of names) write(join(dir, name), `prebuilt ${name}\n`);
  return dir;
}

async function prepareCommit(seed, base) {
  const r = await runNode(RELEASE, [
    "prepare", "--tag", "v1.1.0", "--ref", "master", "--root", seed, "--remote", "origin",
    "--repo", DEFAULT_REPO,
  ], seed);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  return JSON.parse(r.stdout);
}

test("release sequence accepts assets built from the prepared tag commit", { skip: SEQUENCE_SKIP }, async (t) => {
  const { seed, origin } = makeReleaseRepo(t);
  const served = tmpDir(t, "swarm-served-");
  const dist = join(tmpDir(t, "swarm-seqdist-"), "dist");
  const prebuilt = prebuiltDir(t);
  const base = await serveDir(t, served);
  const prepared = await prepareCommit(seed, base);
  writePrebuilt(prebuilt, { commit: prepared.commit });
  const args = [...sequenceArgs({ seed, dist, base }), "--upload-dir", served,
    "--assets-dir", prebuilt, "--commit", prepared.commit];
  const r = await runNode(RELEASE, ["finish", ...args], seed);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(git(origin, "rev-parse", "master"), prepared.head, "the ref advances to the prepared head");
  assert.equal(readFileSync(join(served, "swarm-linux-x64"), "utf8"), "prebuilt swarm-linux-x64\n",
    "the uploaded asset is the matrix build, not a host build");
});

test("release sequence refuses prebuilt assets with no provenance for the tag commit", { skip: SEQUENCE_SKIP }, async (t) => {
  const { seed, origin } = makeReleaseRepo(t);
  const before = git(origin, "rev-parse", "master");
  const served = tmpDir(t, "swarm-served-");
  const prebuilt = prebuiltDir(t);
  const base = await serveDir(t, served);
  const r = await runNode(RELEASE, [...sequenceArgs({ seed, dist: join(tmpDir(t, "swarm-seqdist-"), "dist"), base }),
    "--upload-dir", served, "--assets-dir", prebuilt], seed);
  assert.notEqual(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stderr, /provenance/);
  assert.equal(git(origin, "rev-parse", "master"), before, "unaudited bytes never reach the upload");
  assert.equal(existsSync(join(served, "swarm-linux-x64")), false);
});

test("release sequence refuses prebuilt assets built from another commit", { skip: SEQUENCE_SKIP }, async (t) => {
  const { seed } = makeReleaseRepo(t);
  const served = tmpDir(t, "swarm-served-");
  const prebuilt = prebuiltDir(t);
  writePrebuilt(prebuilt, { commit: "a".repeat(40) });
  const base = await serveDir(t, served);
  const r = await runNode(RELEASE, [...sequenceArgs({ seed, dist: join(tmpDir(t, "swarm-seqdist-"), "dist"), base }),
    "--upload-dir", served, "--assets-dir", prebuilt], seed);
  assert.notEqual(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stderr, /not the tag commit/);
  assert.equal(existsSync(join(served, "swarm-linux-x64")), false);
});

test("release sequence refuses prebuilt assets whose bytes changed after the build", { skip: SEQUENCE_SKIP }, async (t) => {
  // The manifest already names the tag at HEAD, so the tag commit is that HEAD and the
  // provenance the fixture writes can name it exactly.
  const repo = makeRepo(t, "swarm-seq-drift-");
  write(join(repo.seed, ".claude-plugin", "marketplace.json"), MARKETPLACE);
  write(
    join(repo.seed, "plugins", "swarm", ".claude-plugin", "plugin.json"),
    '{"name":"swarm","repository":"https://github.com/andrewmaston1988/claude-plugin-marketplace"}',
  );
  write(join(repo.seed, "plugins", "swarm", "bin", "release.json"), '{"tag":"v1.1.0"}');
  git(repo.seed, "add", "-A");
  git(repo.seed, "commit", "-qm", "release v1.1.0");
  git(repo.seed, "tag", "v1.1.0");
  const commit = git(repo.seed, "rev-parse", "HEAD");
  push(repo.seed, "master", "--tags");

  const served = tmpDir(t, "swarm-served-");
  const prebuilt = prebuiltDir(t);
  const digests = Object.fromEntries(ASSETS.map((name) => [name, sha256(join(prebuilt, name))]));
  digests["swarm-linux-x64"] = "0".repeat(64);
  writePrebuilt(prebuilt, { commit, digests });
  const base = await serveDir(t, served);
  const r = await runNode(RELEASE, [...sequenceArgs({ seed: repo.seed, dist: join(tmpDir(t, "swarm-seqdist-"), "dist"), base }),
    "--upload-dir", served, "--assets-dir", prebuilt], repo.seed);
  assert.notEqual(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stderr, /swarm-linux-x64.*provenance|provenance.*swarm-linux-x64/);
});

test("release sequence refuses a prebuilt asset the provenance does not identify", { skip: SEQUENCE_SKIP }, async (t) => {
  const { seed } = makeReleaseRepo(t);
  const served = tmpDir(t, "swarm-served-");
  const prebuilt = prebuiltDir(t);
  const digests = Object.fromEntries(ASSETS.slice(1).map((name) => [name, sha256(join(prebuilt, name))]));
  writePrebuilt(prebuilt, { commit: "b".repeat(40), digests });
  const base = await serveDir(t, served);
  const r = await runNode(RELEASE, [...sequenceArgs({ seed, dist: join(tmpDir(t, "swarm-seqdist-"), "dist"), base }),
    "--upload-dir", served, "--assets-dir", prebuilt], seed);
  assert.notEqual(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stderr, /not the tag commit|provenance/);
});

test("the release workflow resolves the tag commit before building and verifies provenance", () => {
  const workflow = readFileSync(join(ROOT, ".github/workflows/swarm-release.yml"), "utf8");
  assert.match(workflow, /^\s{2}prepare:/m, "a prepare job resolves the tag commit");
  assert.match(workflow, /needs:\s*prepare/, "the build matrix waits for the tag commit");
  assert.match(workflow, /ref:\s*\$\{\{\s*needs\.prepare\.outputs\.commit\s*\}\}/,
    "the build checks out the resolved tag commit");
  assert.match(workflow, /provenance-/, "the build records the commit and digests it built");
  assert.match(workflow, /release-swarm\.mjs finish/, "the release job consumes only identified assets");
});

test("release refuses an operator repository override that differs from the plugin manifest", { skip: SEQUENCE_SKIP }, async (t) => {
  const { seed, origin } = makeReleaseRepo(t);
  const served = tmpDir(t, "swarm-served-");
  const base = await serveDir(t, served);
  const args = [...sequenceArgs({ seed, dist: join(tmpDir(t, "swarm-seqdist-"), "dist"), base }), "--upload-dir", served]
    .map((part) => (part === DEFAULT_REPO ? "fork/other" : part));
  const r = await runNode(RELEASE, args, seed);
  assert.notEqual(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stderr, /does not match the plugin manifest/);
  assert.equal(git(origin, "tag", "--list", "v1.1.0"), "", "a mismatched repository is rejected before the tag is pushed");
});

test("release validates a repository override before pushing the tag", { skip: SEQUENCE_SKIP }, async (t) => {
  const { seed, origin } = makeReleaseRepo(t);
  const served = tmpDir(t, "swarm-served-");
  const base = await serveDir(t, served);
  const args = [...sequenceArgs({ seed, dist: join(tmpDir(t, "swarm-seqdist-"), "dist"), base }), "--upload-dir", served]
    .map((part) => (part === DEFAULT_REPO ? "not a slug; echo pwned" : part));
  const r = await runNode(RELEASE, args, seed);
  assert.notEqual(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stderr, /invalid repository/);
  assert.equal(git(origin, "tag", "--list", "v1.1.0"), "", "the tag is not pushed before the override is validated");
});

test("release refuses a remote that points at another repository", { skip: SEQUENCE_SKIP }, async (t) => {
  const { seed, origin } = makeReleaseRepo(t);
  // The raw remote URL names a fork; `insteadOf` keeps the fixture's pushes local while the
  // release script still sees the configured URL, as it would on a fork dispatch.
  git(seed, "remote", "set-url", "origin", "https://github.com/fork/other.git");
  git(seed, "config", `url.${origin}.insteadOf`, "https://github.com/fork/other.git");
  const served = tmpDir(t, "swarm-served-");
  const base = await serveDir(t, served);
  const r = await runNode(RELEASE, [...sequenceArgs({ seed, dist: join(tmpDir(t, "swarm-seqdist-"), "dist"), base }),
    "--upload-dir", served], seed);
  assert.notEqual(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stderr, /points at fork\/other/);
  assert.equal(git(origin, "tag", "--list", "v1.1.0"), "", "the mismatch is rejected before the tag is pushed");
});

test("release refuses a production remote that names no GitHub repository", { skip: SEQUENCE_SKIP }, async (t) => {
  const { seed, origin } = makeReleaseRepo(t);
  git(seed, "remote", "set-url", "origin", "https://gitlab.com/fork/other.git");
  const served = tmpDir(t, "swarm-served-");
  const base = await serveDir(t, served);
  const r = await runNode(RELEASE, [...sequenceArgs({ seed, dist: join(tmpDir(t, "swarm-seqdist-"), "dist"), base }),
    "--upload-dir", served], seed);
  assert.notEqual(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stderr, /names no GitHub repository/);
  assert.equal(git(origin, "tag", "--list", "v1.1.0"), "",
    "an unrecognized remote is rejected before the tag is pushed");
});

test("finish requires the full tag commit, never an abbreviation", { skip: SEQUENCE_SKIP }, async (t) => {
  const { seed, origin } = makeReleaseRepo(t);
  const full = git(origin, "rev-parse", "master");
  const served = tmpDir(t, "swarm-served-");
  const base = await serveDir(t, served);
  const r = await runNode(RELEASE, ["finish", ...sequenceArgs({ seed, dist: join(tmpDir(t, "swarm-seqdist-"), "dist"), base }),
    "--upload-dir", served, "--commit", full.slice(0, 12)], seed);
  assert.notEqual(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stderr, /invalid tag commit/);
  assert.equal(git(origin, "tag", "--list", "v1.1.0"), "", "the tag is not pushed for an abbreviated commit");
});

test("build refuses a target outside the release contract before invoking cargo", async (t) => {
  const r = await runNode(RELEASE, ["build", "--target", "x86_64-unknown-freebsd",
    "--output", tmpDir(t, "swarm-build-")]);
  assert.notEqual(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stderr, /no release asset/);
});

test("repositorySlug keeps dots in a repository name", (t) => {
  const root = tmpDir(t, "swarm-slug-dots-");
  const source = join(root, "plugins", "swarm");
  write(join(source, ".claude-plugin", "plugin.json"),
    JSON.stringify({ name: "swarm", repository: "git@github.com:example/my.plugin.git" }));
  assert.equal(repositorySlug(source), "example/my.plugin");
});

test("the release repository comes from the plugin manifest, not GITHUB_REPOSITORY", (t) => {
  const root = tmpDir(t, "swarm-slug-");
  const source = join(root, "plugins", "swarm");
  write(join(source, ".claude-plugin", "plugin.json"),
    JSON.stringify({ name: "swarm", repository: "https://github.com/example/plugin" }));
  const saved = process.env.GITHUB_REPOSITORY;
  process.env.GITHUB_REPOSITORY = "fork/other";
  try {
    assert.equal(repositorySlug(source), "example/plugin", "the plugin manifest wins");
    assert.equal(repositorySlug(join(root, "absent")), DEFAULT_REPO,
      "a missing manifest falls back to the repository the fetchers request, never the environment");
  } finally {
    if (saved === undefined) delete process.env.GITHUB_REPOSITORY;
    else process.env.GITHUB_REPOSITORY = saved;
  }
});
