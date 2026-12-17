// Release sequence for the swarm binary, invoked by .github/workflows/swarm-release.yml.
// `prepare` commits, tags and pushes while <ref> still serves the previous manifest;
// `build` compiles one target's asset from the release contract; `finish` attaches only
// assets whose provenance names the tag commit. Without a subcommand the whole sequence
// runs locally. SWARM_RELEASE_* and their --flags are fixture seams.

import { spawnSync } from "node:child_process";
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ASSETS, DEFAULT_REPO, SUMS_ASSET, assetForTarget, checkRepositoryBinding, isValidRepository,
  isValidTag, repositoryFromRemote, sha256,
} from "./release-contract.mjs";

export { ASSETS, DEFAULT_REPO };

/** A tag commit is always the full object id `git rev-parse` printed, never an
 * abbreviation: finish compares it byte for byte against the tag's resolved commit. */
const COMMIT_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const PROVENANCE_RE = /^provenance-.+\.json$/;
const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));

function fail(message) {
  throw new Error(message);
}

function git(args, { cwd, allowFailure = false, input } = {}) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", input });
  if (!allowFailure && result.status !== 0) {
    fail(`git ${args.join(" ")} failed: ${(result.stderr || result.stdout || "").trim()}`);
  }
  return result;
}

/** A fixture seam: the command is an operator/fixture string, run through the shell. */
function run(command, { cwd, env = {}, allowFailure = false } = {}) {
  const result = spawnSync("sh", ["-c", command], {
    cwd, encoding: "utf8", env: { ...process.env, ...env },
  });
  if (!allowFailure && result.status !== 0) {
    fail(`\`${command}\` failed: ${(result.stderr || result.stdout || "").trim()}`);
  }
  return result;
}

/** Production commands (git, gh, the verifier) take an argv, never a shell string. */
function runArgs(command, args, { cwd, env = {}, allowFailure = false } = {}) {
  const result = spawnSync(command, args, { cwd, encoding: "utf8", env: { ...process.env, ...env } });
  if (!allowFailure && result.status !== 0) {
    fail(`${command} ${args.join(" ")} failed: ${(result.stderr || result.stdout || "").trim()}`);
  }
  return result;
}

function parseArgs(argv) {
  const options = {};
  const positional = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const name = arg.slice(2);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) fail(`--${name} needs a value`);
    options[name] = value;
    index += 1;
  }
  return { options, positional };
}

function pick(options, positional, name, envName, index, fallback) {
  return options[name] ?? positional[index] ?? process.env[envName] ?? fallback;
}

function assertTag(tag) {
  if (!isValidTag(tag)) fail(`invalid release tag: ${tag}`);
}

function assertRef(ref) {
  if (!/^[A-Za-z0-9._/-]+$/.test(ref) || ref.startsWith("-")) fail(`invalid ref: ${ref}`);
}

function assertRepository(repo) {
  if (!isValidRepository(repo)) fail(`invalid repository: ${JSON.stringify(repo)}`);
}

/** The marketplace entry that names the swarm source, resolved inside <root>. */
export function swarmSource(root) {
  const marketplacePath = join(root, ".claude-plugin", "marketplace.json");
  let marketplace;
  try {
    marketplace = JSON.parse(readFileSync(marketplacePath, "utf8"));
  } catch (error) {
    fail(`cannot read ${marketplacePath}: ${error.message}`);
  }
  const entry = (marketplace.plugins || []).find((plugin) => plugin.name === "swarm");
  if (!entry || typeof entry.source !== "string" || !entry.source) {
    fail(`${marketplacePath} has no swarm plugin source`);
  }
  const sourceAbs = resolve(root, entry.source);
  const relativeSource = relative(root, sourceAbs);
  if (relativeSource.startsWith("..") || relativeSource.split(sep).includes("..")) {
    fail(`swarm source ${entry.source} escapes the checkout`);
  }
  return { sourceAbs, sourceRel: relativeSource.split(sep).join("/") };
}

/** `{"tag":"<tag>"}` and nothing else: the fetchers' strict Node-free grammar. */
export function manifestText(tag) {
  return `{"tag":"${tag}"}`;
}

/** The repository the fetchers request, from the swarm plugin's own `repository` field.
 * The environment is deliberately not consulted: a release cut from a fork must publish
 * there or fail, never advertise URLs the installed fetchers do not request. */
export function repositorySlug(sourceAbs) {
  let plugin;
  try {
    plugin = JSON.parse(readFileSync(join(sourceAbs, ".claude-plugin", "plugin.json"), "utf8"));
  } catch {
    return DEFAULT_REPO;
  }
  const declared = typeof plugin?.repository === "string" ? plugin.repository.trim() : "";
  if (declared === "") return DEFAULT_REPO;
  const slug = repositoryFromRemote(declared);
  if (!slug) fail(`plugin repository ${JSON.stringify(declared)} is not a github owner/name`);
  return slug;
}

function resolveRepository(sourceAbs, override) {
  const declared = repositorySlug(sourceAbs);
  assertRepository(declared);
  if (override !== undefined && override !== null && override !== "") {
    assertRepository(override);
    if (override !== declared) {
      fail(`repository ${override} does not match the plugin manifest's ${declared}; the fetchers request ${declared}`);
    }
  }
  return declared;
}

/** The configured URL, read raw so a local `insteadOf` rewrite cannot mask the real remote. */
function remoteUrlOf(remote, cwd) {
  const configured = git(["config", "--get", `remote.${remote}.url`], { cwd, allowFailure: true });
  if (configured.status === 0 && configured.stdout.trim()) return configured.stdout.trim();
  const resolved = git(["remote", "get-url", remote], { cwd, allowFailure: true });
  return resolved.status === 0 ? resolved.stdout.trim() : remote;
}

function bindRepository({ root, remote, repo }) {
  const { sourceAbs, sourceRel } = swarmSource(root);
  const repository = resolveRepository(sourceAbs, repo);
  const remoteUrl = remoteUrlOf(remote, root);
  const mismatch = checkRepositoryBinding(remoteUrl, repository, `remote ${remote}`);
  if (mismatch) fail(mismatch);
  return { repository, remoteUrl, sourceRel, manifestRel: `${sourceRel}/bin/release.json` };
}

function writeSums(dist) {
  const lines = ASSETS.map(([asset]) => `${sha256(readFileSync(join(dist, asset)))}  ${asset}`);
  writeFileSync(join(dist, SUMS_ASSET), `${lines.join("\n")}\n`);
}

/** Every prebuilt byte must be identified by the build job that produced it: a
 * provenance-*.json records the commit its checkout resolved and the digest of each asset
 * it built. Anything else could be a different tree with the same asset names. */
function readProvenance(assetsDir, commit) {
  const dir = resolve(assetsDir);
  const files = readdirSync(dir).filter((name) => PROVENANCE_RE.test(name)).sort();
  if (files.length === 0) {
    fail(`prebuilt assets carry no provenance-*.json identifying the tag commit ${commit}`);
  }
  const recorded = new Map();
  for (const name of files) {
    let data;
    try {
      data = JSON.parse(readFileSync(join(dir, name), "utf8"));
    } catch (error) {
      fail(`cannot read prebuilt ${name}: ${error.message}`);
    }
    if (data?.commit !== commit) {
      fail(`prebuilt ${name} was built from ${JSON.stringify(data?.commit)}, not the tag commit ${commit}`);
    }
    for (const [asset, digest] of Object.entries(data.assets ?? {})) {
      if (!/^[0-9a-f]{64}$/.test(String(digest))) fail(`prebuilt ${name} records an invalid digest for ${asset}`);
      if (recorded.has(asset) && recorded.get(asset) !== digest) fail(`prebuilt provenance disagrees on ${asset}`);
      recorded.set(asset, digest);
    }
  }
  return recorded;
}

/** Use the assets a build matrix produced on the runners that can build them: no stock
 * runner can produce all five targets, so the release job only attaches and verifies the
 * bytes — after proving they came from the tag commit. */
function usePrebuiltAssets(assetsDir, dist, commit) {
  mkdirSync(dist, { recursive: true });
  const recorded = readProvenance(assetsDir, commit);
  for (const [asset] of ASSETS) {
    const source = join(resolve(assetsDir), asset);
    if (!existsSync(source)) fail(`prebuilt asset missing: ${source}`);
    if (statSync(source).size === 0) fail(`prebuilt asset is empty: ${source}`);
    if (!recorded.has(asset)) {
      fail(`prebuilt ${asset} is not identified by any provenance-*.json from the tag commit ${commit}`);
    }
    const actual = sha256(readFileSync(source));
    if (actual !== recorded.get(asset)) {
      fail(`prebuilt ${asset} digest ${actual} does not match its provenance ${recorded.get(asset)}`);
    }
    copyFileSync(source, join(dist, asset));
  }
}

function defaultBuild({ checkout, output, target }) {
  const rust = join(checkout, "plugins", "swarm", "rust");
  run(`cargo build --release --target ${target}`, { cwd: rust });
  // The output name is the contract's asset; cargo's own artifact name follows from it.
  const binary = basename(output).endsWith(".exe") ? "swarm.exe" : "swarm";
  const built = join(rust, "target", target, "release", binary);
  if (!existsSync(built)) fail(`build produced no ${built}`);
  mkdirSync(dirname(output), { recursive: true });
  copyFileSync(built, output);
}

/** Build one target's asset, naming the output from the release contract so the matrix
 * cannot carry its own target-to-filename table. */
export function buildAsset({ target, output, checkout = process.cwd() } = {}) {
  const asset = assetForTarget(target);
  const dest = join(resolve(output), asset);
  defaultBuild({ checkout: resolve(checkout), target, output: dest });
  return { target, asset, output: dest };
}

function defaultUpload({ tag, files, repo = DEFAULT_REPO }) {
  assertRepository(repo);
  const view = spawnSync("gh", ["release", "view", tag, "--repo", repo], { encoding: "utf8" });
  if (view.status !== 0) {
    runArgs("gh", ["release", "create", tag, "--repo", repo, "--title", tag, "--notes", `swarm ${tag}`]);
  }
  runArgs("gh", ["release", "upload", tag, ...files, "--repo", repo, "--clobber"]);
}

/** Write and validate the manifest, commit it as C (or keep the current commit when the
 * checked-out file already names the tag), tag C and push the tag while <ref> still serves
 * the previous release. Returns the tag commit and the commit the ref may advance to. */
export function prepare({ tag, ref = "master", root = process.cwd(), remote = "origin", repo } = {}) {
  assertTag(tag);
  assertRef(ref);
  root = resolve(root);
  const bound = bindRepository({ root, remote, repo });
  const manifestAbs = join(root, bound.manifestRel);

  mkdirSync(dirname(manifestAbs), { recursive: true });
  const wanted = manifestText(tag);
  const previous = existsSync(manifestAbs) ? readFileSync(manifestAbs, "utf8") : null;
  if (previous !== wanted) writeFileSync(manifestAbs, wanted);
  git(["add", "--", bound.manifestRel], { cwd: root });
  const staged = git(["diff", "--cached", "--quiet", "--", bound.manifestRel], {
    cwd: root, allowFailure: true,
  });
  if (staged.status === 1) {
    git([
      "-c", `user.name=${process.env.SWARM_RELEASE_GIT_NAME || "swarm-release"}`,
      "-c", `user.email=${process.env.SWARM_RELEASE_GIT_EMAIL || "swarm-release@users.noreply.github.com"}`,
      "commit", "-m", `Release swarm ${tag}`, "--", bound.manifestRel,
    ], { cwd: root });
  } else if (staged.status !== 0) {
    fail(`cannot inspect the staged manifest: ${staged.stderr.trim()}`);
  }
  const head = git(["rev-parse", "HEAD"], { cwd: root }).stdout.trim();

  // C is the commit that last changed the manifest, which is HEAD when this run committed it.
  // When the checked-out manifest already named the tag, HEAD may be a later unrelated commit:
  // tagging HEAD there would make `rev-list -1 HEAD -- <manifest>` name a different commit, and
  // verify-swarm-release's `manifestCommit === tagCommit` check would fail after the ref moved.
  const commit = git(["rev-list", "-1", "HEAD", "--", bound.manifestRel], { cwd: root }).stdout.trim();
  if (commit === "") fail(`${head} has no commit for ${bound.manifestRel}`);
  const treeManifest = git(["show", `${commit}:${bound.manifestRel}`], { cwd: root, allowFailure: true });
  if (treeManifest.status !== 0) fail(`${commit} does not carry ${bound.manifestRel}`);
  if (treeManifest.stdout.trim() !== wanted) fail(`${commit}:${bound.manifestRel} does not name ${tag}`);

  const existing = git(["rev-parse", "--verify", "--quiet", `refs/tags/${tag}`], { cwd: root, allowFailure: true });
  if (existing.status === 0) {
    if (existing.stdout.trim() !== commit) fail(`tag ${tag} already points elsewhere`);
  } else {
    git(["tag", tag, commit], { cwd: root });
  }
  git(["push", "--quiet", remote, `refs/tags/${tag}`], { cwd: root });
  return { ...bound, tag, ref, root, remote, commit, head };
}

/** The finish half of the split workflow: the prepare job already pushed the tag, the build
 * matrix checked out <commit>, and this verifies the tag still names it before attaching. */
function verifyPrepared({ tag, ref, root, remote, repo, commit }) {
  if (typeof commit !== "string" || !COMMIT_RE.test(commit)) fail(`invalid tag commit: ${commit}`);
  const bound = bindRepository({ root, remote, repo });
  const fetched = git(["fetch", "--quiet", "--force", remote, `refs/tags/${tag}:refs/tags/${tag}`], {
    cwd: root, allowFailure: true,
  });
  if (fetched.status !== 0) fail(`cannot fetch tag ${tag} from ${remote}: ${fetched.stderr.trim()}`);
  const tagCommit = git(["rev-parse", "--verify", `${tag}^{commit}`], { cwd: root, allowFailure: true });
  if (tagCommit.status !== 0) fail(`tag ${tag} does not exist in ${remote}`);
  const resolved = tagCommit.stdout.trim();
  if (resolved !== commit) fail(`tag ${tag} points at ${resolved}, expected ${commit}`);
  const treeManifest = git(["show", `${commit}:${bound.manifestRel}`], { cwd: root, allowFailure: true });
  if (treeManifest.status !== 0) fail(`${commit} does not carry ${bound.manifestRel}`);
  if (treeManifest.stdout.trim() !== manifestText(tag)) fail(`${commit}:${bound.manifestRel} does not name ${tag}`);
  const head = git(["rev-parse", "HEAD"], { cwd: root }).stdout.trim();
  if (git(["merge-base", "--is-ancestor", commit, head], { cwd: root, allowFailure: true }).status !== 0) {
    fail(`the tag commit ${commit} is not in the release checkout ${head}`);
  }
  return { ...bound, tag, ref, root, remote, commit, head };
}

/**
 * Run the release sequence. Exported so a fixture can drive it in-process; the CLI below is
 * the production entry point the workflow invokes. `prepared` skips the manifest/tag half
 * when a prepare job already ran.
 */
export function release({
  tag, ref = "master", root = process.cwd(), dist, remote = "origin", repo,
  downloadBase, buildCmd, uploadCmd, uploadDir, verifyCmd, assetsDir, commit, prepared = false,
} = {}) {
  assertTag(tag);
  assertRef(ref);
  root = resolve(root);
  const state = prepared
    ? verifyPrepared({ tag, ref, root, remote, repo, commit })
    : prepare({ tag, ref, root, remote, repo });
  dist = resolve(dist || mkdtempSync(join(tmpdir(), "swarm-dist-")));
  const customVerify = verifyCmd || process.env.SWARM_RELEASE_VERIFY_CMD;
  const verifyArgs = (args) => {
    if (customVerify) return run(`${customVerify} ${args.map((part) => JSON.stringify(part)).join(" ")}`, { cwd: root });
    return runArgs(process.execPath, [join(SCRIPT_DIR, "verify-swarm-release.mjs"), ...args], { cwd: root });
  };

  if (assetsDir) {
    usePrebuiltAssets(assetsDir, dist, state.commit);
  } else {
    const buildRoot = mkdtempSync(join(tmpdir(), "swarm-release-"));
    let worktreeAdded = false;
    try {
      git(["worktree", "add", "--detach", "--force", buildRoot, tag], { cwd: root });
      worktreeAdded = true;
      mkdirSync(dist, { recursive: true });
      for (const [asset] of ASSETS) rmSync(join(dist, asset), { force: true });
      rmSync(join(dist, SUMS_ASSET), { force: true });
      const env = {
        SWARM_RELEASE_TAG: tag,
        SWARM_RELEASE_CHECKOUT: buildRoot,
        SWARM_RELEASE_SOURCE: join(buildRoot, state.sourceRel),
        SWARM_RELEASE_DIST: dist,
      };
      for (const [asset, target] of ASSETS) {
        const output = join(dist, asset);
        if (buildCmd) {
          run(buildCmd, {
            cwd: buildRoot,
            env: { ...env, SWARM_RELEASE_ASSET: asset, SWARM_RELEASE_TARGET: target, SWARM_RELEASE_OUTPUT: output },
          });
        } else {
          defaultBuild({ checkout: buildRoot, output, target });
        }
        if (!existsSync(output)) fail(`build did not produce ${asset}`);
      }
    } finally {
      if (worktreeAdded) git(["worktree", "remove", "--force", buildRoot], { cwd: root, allowFailure: true });
      rmSync(buildRoot, { recursive: true, force: true });
    }
  }
  writeSums(dist);

  // Attach the bare assets and SHA256SUMS to the tag's release.
  const files = [...ASSETS.map(([asset]) => join(dist, asset)), join(dist, SUMS_ASSET)];
  if (uploadCmd) {
    run(uploadCmd, {
      cwd: root,
      env: {
        SWARM_RELEASE_TAG: tag, SWARM_RELEASE_DIST: dist,
        SWARM_RELEASE_FILES: files.join("\n"),
      },
    });
  } else if (uploadDir) {
    const target = resolve(uploadDir);
    mkdirSync(target, { recursive: true });
    for (const file of files) copyFileSync(file, join(target, file.slice(dist.length + 1)));
  } else {
    defaultUpload({ tag, files, repo: state.repository });
  }

  // Every asset must be downloadable from the tag's URL with the built digest.
  const assetsArgs = ["assets", "--tag", tag, "--repo", state.repository, "--dist", dist];
  if (downloadBase) assetsArgs.push("--download-base", downloadBase);
  verifyArgs(assetsArgs);

  // Only now does the ref the marketplace serves move. Fast-forward only. Push the prepared
  // head, not the tag's manifest commit: in the no-new-commit case the tag is an ancestor of
  // the checkout, and pushing it would not be a fast-forward.
  git(["fetch", "--quiet", state.remote, state.ref], { cwd: root });
  const remoteTip = git(["rev-parse", "FETCH_HEAD"], { cwd: root }).stdout.trim();
  if (git(["merge-base", "--is-ancestor", remoteTip, state.head], { cwd: root, allowFailure: true }).status !== 0) {
    fail(`${state.head} is not a fast-forward of ${state.remote}/${state.ref}`);
  }
  git(["push", "--quiet", state.remote, `${state.head}:refs/heads/${state.ref}`], { cwd: root });

  // Prove it from a fresh clone of origin, never the job's workspace.
  verifyArgs(["ref", "--tag", tag, "--ref", state.ref, "--repo", state.repository, "--remote", state.remoteUrl]);

  return { commit: state.commit, tag, ref, dist, repo: state.repository };
}

function main() {
  const argv = process.argv.slice(2);
  const command = ["prepare", "finish", "build"].includes(argv[0]) ? argv.shift() : "release";
  const { options, positional } = parseArgs(argv);
  if (command === "build") {
    const target = pick(options, positional, "target", "SWARM_RELEASE_TARGET", 0);
    const output = pick(options, positional, "output", "SWARM_RELEASE_OUTPUT_DIR", 1);
    if (!target || !output) fail("usage: release-swarm.mjs build --target <triple> --output <dir>");
    const result = buildAsset({
      target,
      output,
      checkout: pick(options, positional, "checkout", "SWARM_RELEASE_CHECKOUT", 2, process.cwd()),
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }
  const tag = pick(options, positional, "tag", "SWARM_RELEASE_TAG", 0);
  const ref = pick(options, positional, "ref", "SWARM_RELEASE_REF", 1, "master");
  if (!tag) fail("usage: release-swarm.mjs [prepare|finish] --tag <tag> [--ref master]");
  const common = {
    tag,
    ref,
    root: pick(options, positional, "root", "SWARM_RELEASE_ROOT", 2, process.cwd()),
    remote: pick(options, positional, "remote", "SWARM_RELEASE_REMOTE", 3, "origin"),
    repo: options.repo || process.env.GITHUB_REPOSITORY,
  };
  if (command === "prepare") {
    const result = prepare(common);
    process.stdout.write(`${JSON.stringify({ commit: result.commit, head: result.head })}\n`);
    return;
  }
  const result = release({
    ...common,
    dist: options.dist || process.env.SWARM_RELEASE_DIST,
    downloadBase: options["download-base"] || process.env.SWARM_RELEASE_DOWNLOAD_BASE,
    buildCmd: options["build-cmd"] || process.env.SWARM_RELEASE_BUILD_CMD,
    uploadCmd: options["upload-cmd"] || process.env.SWARM_RELEASE_UPLOAD_CMD,
    uploadDir: options["upload-dir"] || process.env.SWARM_RELEASE_UPLOAD_DIR,
    assetsDir: options["assets-dir"] || process.env.SWARM_RELEASE_ASSETS_DIR,
    verifyCmd: options["verify-cmd"] || process.env.SWARM_RELEASE_VERIFY_CMD,
    commit: options.commit || process.env.SWARM_RELEASE_COMMIT,
    prepared: command === "finish",
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`release-swarm: ${error.message}\n`);
    process.exit(1);
  }
}
