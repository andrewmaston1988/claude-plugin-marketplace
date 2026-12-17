#!/usr/bin/env node
// The release job's two checkpoints, testable against a bare origin and a local server:
// `assets` runs before the consumer ref moves; `ref` clones origin fresh afterwards.
// Exit codes: 0 verified, 1 check failed, 2 usage error (see usage()).


import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  DEFAULT_REPO, EXPECTED_ASSETS, SUMS_ASSET, checkRepositoryBinding, downloadBase,
  isValidRepository, isValidTag, sha256,
} from "./release-contract.mjs";

// The one five-asset contract shared by the build matrix, the publisher and the fetchers.
export { DEFAULT_REPO, EXPECTED_ASSETS, SUMS_ASSET, downloadBase, sha256 };
export const DEFAULT_BASE_URL = downloadBase();

class Fail extends Error {}

function assertTag(tag) {
  if (!isValidTag(tag)) {
    throw new Fail(`invalid release tag: ${JSON.stringify(tag)}`);
  }
}

function assertRepo(repo) {
  if (!isValidRepository(repo)) {
    throw new Fail(`invalid repository: ${JSON.stringify(repo)}`);
  }
}

// `SHA256SUMS` lines are `<lowercase hex>  <name>` (binary mode `*` allowed).
// Anything else is a malformed manifest: refusing it is safer than guessing.
export function parseSums(text) {
  const entries = new Map();
  for (const raw of text.split(/\r?\n/)) {
    if (raw.trim() === "") continue;
    const m = /^([0-9a-fA-F]{64})[ \t]+\*?(.+)$/.exec(raw);
    if (!m) throw new Fail(`malformed SHA256SUMS line: ${JSON.stringify(raw)}`);
    const name = m[2].trim();
    if (name === "" || name.includes("/") || name.includes("\\")) {
      throw new Fail(`unsafe SHA256SUMS asset name: ${JSON.stringify(name)}`);
    }
    if (entries.has(name)) throw new Fail(`duplicate SHA256SUMS entry: ${name}`);
    entries.set(name, m[1].toLowerCase());
  }
  if (entries.size === 0) throw new Fail("SHA256SUMS is empty");
  return entries;
}

async function download(url, fetchImpl) {
  let res;
  try {
    res = await fetchImpl(url, { redirect: "follow" });
  } catch (err) {
    throw new Fail(`GET ${url} failed: ${err?.message ?? err}`);
  }
  if (!res.ok || res.status >= 400) {
    throw new Fail(`GET ${url} returned HTTP ${res.status}`);
  }
  const body = Buffer.from(await res.arrayBuffer());
  if (body.length === 0) throw new Fail(`GET ${url} returned an empty body`);
  return body;
}

export async function verifyAssets({
  tag,
  dist,
  repo = DEFAULT_REPO,
  baseUrl = downloadBase(repo),
  fetchImpl = globalThis.fetch,
  log = (line) => process.stdout.write(`${line}\n`),
}) {
  assertTag(tag);
  assertRepo(repo);
  if (!dist) throw new Fail("assets requires --dist <dir> of locally built files");

  const local = new Map();
  for (const name of EXPECTED_ASSETS) {
    const path = join(dist, name);
    let body;
    try {
      body = readFileSync(path);
    } catch {
      throw new Fail(`locally built asset missing: ${path}`);
    }
    if (body.length === 0) throw new Fail(`locally built asset is empty: ${path}`);
    local.set(name, sha256(body));
  }

  const base = baseUrl.replace(/\/+$/, "");
  const sumsBody = await download(`${base}/${tag}/${SUMS_ASSET}`, fetchImpl);

  // The build's own manifest, when present, must be uploaded byte-for-byte: a
  // reordered or reformatted manifest is still not what the job produced.
  const localSums = join(dist, SUMS_ASSET);
  if (existsSync(localSums)) {
    const builtSums = sha256(readFileSync(localSums));
    const servedSums = sha256(sumsBody);
    if (builtSums !== servedSums) {
      throw new Fail(`${SUMS_ASSET}: downloaded digest ${servedSums} does not match locally built ${builtSums}`);
    }
  }

  const entries = parseSums(sumsBody.toString("utf8"));

  const extra = [...entries.keys()].filter((name) => !EXPECTED_ASSETS.includes(name));
  const missing = EXPECTED_ASSETS.filter((name) => !entries.has(name));
  if (extra.length || missing.length) {
    const parts = [];
    if (missing.length) parts.push(`missing ${missing.join(", ")}`);
    if (extra.length) parts.push(`unexpected ${extra.join(", ")}`);
    throw new Fail(`${SUMS_ASSET} asset set: ${parts.join("; ")}`);
  }

  for (const name of EXPECTED_ASSETS) {
    const body = await download(`${base}/${tag}/${name}`, fetchImpl);
    const digest = sha256(body);
    const built = local.get(name);
    if (digest !== built) {
      throw new Fail(`${name}: downloaded digest ${digest} does not match locally built ${built}`);
    }
    if (entries.get(name) !== built) {
      throw new Fail(`${name}: ${SUMS_ASSET} lists ${entries.get(name)}, locally built ${built}`);
    }
    log(`assets: ${name} ${digest}`);
  }
  log(`assets: ${tag} ok (${EXPECTED_ASSETS.length} assets + ${SUMS_ASSET})`);
  return { assets: [...EXPECTED_ASSETS], tag };
}

function git(cwd, args) {
  return spawnSync("git", args, { cwd, encoding: "utf8" });
}

function gitOk(cwd, args) {
  const r = git(cwd, args);
  if (r.status !== 0) {
    throw new Fail(`git ${args.join(" ")} failed: ${r.stderr.trim() || `exit ${r.status}`}`);
  }
  return r.stdout.trim();
}

function resolveOrigin(value, cwd) {
  const remote = git(cwd, ["remote", "get-url", value]);
  if (remote.status === 0 && remote.stdout.trim()) return remote.stdout.trim();
  return value;
}

function normalizeSource(source) {
  const s = source.replace(/\\/g, "/").replace(/^\.\/+/, "").replace(/\/+$/, "");
  if (s === "" || s.startsWith("/") || /^[A-Za-z]:/.test(s) || s.split("/").includes("..")) {
    throw new Fail(`unsafe marketplace swarm source: ${JSON.stringify(source)}`);
  }
  return s;
}

// The clone is the check: a manifest that exists only in the release
// workspace, or a tag the origin never received, must fail here.
export function verifyRef({
  tag,
  ref = "master",
  origin = "origin",
  cwd = process.cwd(),
  repo = DEFAULT_REPO,
  log = (line) => process.stdout.write(`${line}\n`),
}) {
  assertTag(tag);
  if (typeof ref !== "string" || ref === "" || ref.startsWith("-") || /[\s~^:?*[\\]/.test(ref)) {
    throw new Fail(`invalid ref: ${JSON.stringify(ref)}`);
  }

  const url = resolveOrigin(origin, cwd);
  // The clone must come from the repository the installed fetchers request; a fork's ref
  // names the same tag while its assets sit somewhere the fetchers never look. The only
  // exemption is an explicit local fixture URL, never an unrecognized production remote.
  if (repo !== null && repo !== undefined) {
    assertRepo(repo);
    const mismatch = checkRepositoryBinding(url, repo, `origin ${url}`);
    if (mismatch) throw new Fail(mismatch);
  }
  const dir = mkdtempSync(join(tmpdir(), "swarm-release-ref-"));
  try {
    gitOk(cwd, ["clone", "--quiet", url, dir]);

    const head = git(dir, ["checkout", "--quiet", ref]);
    if (head.status !== 0) {
      throw new Fail(`origin has no ref ${JSON.stringify(ref)}: ${head.stderr.trim()}`);
    }

    // The marketplace in the fresh clone names the swarm source; never assume
    // the path here, or a moved plugin would be verified against a stale one.
    let marketplace;
    try {
      marketplace = JSON.parse(readFileSync(join(dir, ".claude-plugin", "marketplace.json"), "utf8"));
    } catch (err) {
      throw new Fail(`cannot read the clone's marketplace.json: ${err.message}`);
    }
    const entry = Array.isArray(marketplace?.plugins)
      ? marketplace.plugins.find((plugin) => plugin?.name === "swarm")
      : undefined;
    if (!entry || typeof entry.source !== "string") {
      throw new Fail("the clone's marketplace.json has no swarm entry with a source");
    }
    const source = normalizeSource(entry.source);
    const manifestRel = `${source}/bin/release.json`;

    let manifest;
    try {
      manifest = JSON.parse(readFileSync(join(dir, ...manifestRel.split("/")), "utf8"));
    } catch (err) {
      throw new Fail(`cannot read ${manifestRel} at ${ref}: ${err.message}`);
    }
    if (manifest?.tag !== tag) {
      throw new Fail(`${manifestRel} names ${JSON.stringify(manifest?.tag)}, expected ${JSON.stringify(tag)}`);
    }

    // The tag's own tree must carry the manifest the ref advertises.
    if (git(dir, ["cat-file", "-e", `${tag}:${manifestRel}`]).status !== 0) {
      throw new Fail(`tag ${tag} does not carry ${manifestRel}`);
    }

    const tagCommit = gitOk(dir, ["rev-parse", "--verify", `${tag}^{commit}`]);
    if (git(dir, ["merge-base", "--is-ancestor", tagCommit, "HEAD"]).status !== 0) {
      throw new Fail(`tag ${tag} (${tagCommit}) is not reachable from ${ref}`);
    }
    const manifestCommit = gitOk(dir, ["rev-list", "-1", "HEAD", "--", manifestRel]);
    if (manifestCommit === "") {
      throw new Fail(`${manifestRel} has no commit on ${ref}`);
    }
    if (manifestCommit !== tagCommit) {
      throw new Fail(
        `tag ${tag} points at ${tagCommit}, but ${ref}'s ${manifestRel} was last changed in ${manifestCommit}`,
      );
    }

    log(`ref: ${ref} serves ${manifestRel} naming ${tag} at ${tagCommit}`);
    return { tag, ref, source, tagCommit, manifestCommit };
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

function usage(message) {
  if (message) process.stderr.write(`verify-swarm-release: ${message}\n`);
  process.stderr.write(
    "usage:\n" +
      "  verify-swarm-release.mjs assets --tag <tag> --dist <dir>\n" +
      "      [--repo <owner/name>] [--download-base <url>]\n" +
      "  verify-swarm-release.mjs ref --tag <tag> [--ref <ref>] [--remote <url|remote>]\n" +
      "      [--repo <owner/name>]  (defaults to the contract repository)\n" +
      "  aliases: --base-url for --download-base, --origin for --remote\n",
  );
}

async function main(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        tag: { type: "string" },
        ref: { type: "string" },
        dist: { type: "string" },
        repo: { type: "string" },
        "base-url": { type: "string" },
        "download-base": { type: "string" },
        origin: { type: "string" },
        remote: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (err) {
    usage(err.message);
    return 2;
  }

  const [command, ...rest] = parsed.positionals;
  if (parsed.values.help) {
    usage();
    return 0;
  }
  if (!command) {
    usage("missing command");
    return 2;
  }
  if (rest.length) {
    usage(`unexpected arguments: ${rest.join(" ")}`);
    return 2;
  }

  const tag = parsed.values.tag;
  try {
    if (command === "assets") {
      if (!tag) {
        usage("assets requires --tag");
        return 2;
      }
      await verifyAssets({
        tag,
        dist: parsed.values.dist,
        repo: parsed.values.repo ?? DEFAULT_REPO,
        baseUrl: parsed.values["base-url"] ?? parsed.values["download-base"],
      });
    } else if (command === "ref") {
      if (!tag) {
        usage("ref requires --tag");
        return 2;
      }
      verifyRef({
        tag,
        ref: parsed.values.ref ?? "master",
        origin: parsed.values.remote ?? parsed.values.origin ?? "origin",
        repo: parsed.values.repo,
      });
    } else {
      usage(`unknown command: ${command}`);
      return 2;
    }
  } catch (err) {
    const message = err instanceof Fail ? err.message : err?.stack ?? String(err);
    process.stderr.write(`verify-swarm-release: ${message}\n`);
    return 1;
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
