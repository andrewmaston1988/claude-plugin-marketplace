// The one asset, repository and tag contract the release job, the verifier and the installed
// fetchers obey. The shell fetchers cannot import it, so release-contract.test.mjs pins
// their spelling to this list and to the repository named here.

import { createHash } from "node:crypto";

/** Every released asset and the Rust target that builds it. Windows ARM64 runs the x64
 * binary under emulation, so there is deliberately no `swarm-windows-arm64`. */
export const ASSETS = Object.freeze([
  ["swarm-windows-x64.exe", "x86_64-pc-windows-gnu"],
  ["swarm-darwin-x64", "x86_64-apple-darwin"],
  ["swarm-darwin-arm64", "aarch64-apple-darwin"],
  ["swarm-linux-x64", "x86_64-unknown-linux-gnu"],
  ["swarm-linux-arm64", "aarch64-unknown-linux-gnu"],
]);

export const EXPECTED_ASSETS = Object.freeze(ASSETS.map(([asset]) => asset));

export const SUMS_ASSET = "SHA256SUMS";

/** The repository the installed fetchers request; a release must publish exactly there. */
export const DEFAULT_REPO = "andrewmaston1988/claude-plugin-marketplace";

export const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/** The tag grammar's source. The release scripts import it, and both shell fetchers (which
 * cannot import this module) must spell this exact expression; the shared examples pin
 * both readings to one grammar. */
export const TAG_PATTERN = "[A-Za-z0-9][A-Za-z0-9._+-]*";
export const TAG_RE = new RegExp(`^${TAG_PATTERN}$`);
export const TAG_EXAMPLES = Object.freeze({
  accepted: Object.freeze(["v1.0.0", "v1.0.0-rc.1", "swarm_2026.01+build"]),
  rejected: Object.freeze(["", "-v1", "v1 0", "v1/2", "v1:2", "v1^0"]),
});

export const isValidTag = (tag) => typeof tag === "string" && TAG_RE.test(tag);

export const isValidRepository = (repo) => typeof repo === "string" && REPO_RE.test(repo);

/** The published asset a Rust target builds. An unknown target is a contract error, so a
 * build matrix cannot invent its own output name. */
export function assetForTarget(target) {
  const pair = ASSETS.find(([, built]) => built === target);
  if (!pair) throw new Error(`no release asset for Rust target ${target}`);
  return pair[0];
}

/** One digest spelling: the lowercase hex that SHA256SUMS and the fetchers compare. */
export function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function downloadBase(repo = DEFAULT_REPO) {
  return `https://github.com/${repo}/releases/download`;
}

/** `owner/name` from a supported GitHub remote URL (https, git, ssh with an explicit port,
 * or the scp-like `git@github.com:owner/repo.git`), or null when the URL names no GitHub
 * repository. Dots in either component are ordinary, and a trailing `.git` is not part of
 * the name. */
export function repositoryFromRemote(url) {
  const raw = String(url ?? "").trim();
  let path;
  const scp = /^[^@/\s]+@github\.com:(.+)$/i.exec(raw);
  if (scp) {
    path = scp[1];
  } else {
    let parsed;
    try {
      parsed = new URL(raw.includes("://") ? raw : `https://${raw}`);
    } catch {
      return null;
    }
    if (parsed.hostname.toLowerCase() !== "github.com") return null;
    path = parsed.pathname;
  }
  const parts = path.split("/").filter(Boolean);
  if (parts.length !== 2) return null;
  const slug = `${parts[0]}/${parts[1].replace(/\.git$/i, "")}`;
  return REPO_RE.test(slug) ? slug : null;
}

/** A remote that names no repository but is an explicit local fixture: an absolute path,
 * a drive path, a UNC share or a `file://` URL. Production remotes must resolve to a
 * GitHub slug above rather than silently skipping the repository binding. */
export function isLocalRemote(url) {
  const value = String(url ?? "").trim();
  return (
    value.startsWith("/") ||
    value.startsWith("./") ||
    value.startsWith("../") ||
    value.startsWith("file://") ||
    /^[A-Za-z]:[\\/]/.test(value) ||
    value.startsWith("\\\\")
  );
}

/** One repository-binding policy shared by the publisher and the verifier: a GitHub remote
 * must name `repo`, and only an explicit local fixture remote is exempt. Returns null when
 * bound, or a diagnostic reason when rejected. */
export function checkRepositoryBinding(url, repo, label = "remote") {
  const actual = repositoryFromRemote(url);
  if (actual !== null) {
    return actual === repo ? null : `${label} points at ${actual}, expected ${repo}`;
  }
  if (isLocalRemote(url)) return null;
  return `${label} is ${JSON.stringify(url)}, which names no GitHub repository; expected ${repo}`;
}
