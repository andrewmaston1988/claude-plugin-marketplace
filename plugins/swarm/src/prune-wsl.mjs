import { join } from "node:path";
import { readWslRecord, WSL_RECORD } from "./wsl-record.mjs";
import { winToWsl } from "./wsl/paths.mjs";

// Every byte under `path`, walked with the injected `fs` — real `node:fs` in
// production, a scripted stand-in in tests. Missing/unreadable entries count as
// 0 rather than throwing: a row must still print even if part of the tree is
// already gone. A routed fs cannot walk a distro path from this host; it answers
// the whole row itself, and `null` there means "unmeasurable", never zero.
export function dirSize(fs, path) {
  if (typeof fs.sizeSync === "function") return fs.sizeSync(path);
  let entries;
  try {
    entries = fs.readdirSync(path, { withFileTypes: true });
  } catch {
    return 0;
  }
  let total = 0;
  for (const entry of entries) {
    const full = join(path, entry.name);
    if (entry.isDirectory()) {
      total += dirSize(fs, full);
    } else {
      try {
        total += fs.statSync(full).size;
      } catch {
        // gone between readdir and stat — not this function's problem
      }
    }
  }
  return total;
}

export function runGit(git, distro, { mountRoot = "/mnt" } = {}) {
  return (args, cwd, opts) => {
    if (cwd == null) return git(args, cwd, opts);
    return git(["wsl.exe", "-d", distro, "--", "git", "-C", winToWsl(cwd, mountRoot), ...args], cwd, opts);
  };
}

// Older records may need the configured distro as a fallback.
export function wslDistroOf(fs, resultsDir, cfg) {
  if (!resultsDir) return null;
  const file = join(resultsDir, WSL_RECORD);
  let present = false;
  try { present = fs.existsSync(file); } catch { present = false; }
  if (!present) return null;
  let record = null;
  try { record = readWslRecord(resultsDir, () => fs.readFileSync(file, "utf8")); } catch { record = null; }
  const host = record?.host;
  if (typeof host === "string" && host.startsWith("wsl:")) return host.slice(4) || null;
  if (typeof host === "string") return null;
  return typeof cfg?.wsl?.distro === "string" && cfg.wsl.distro ? cfg.wsl.distro : null;
}

const remotePath = (p) => typeof p === "string"
  && (/^\//.test(p) || /^[A-Za-z]:[\\/]/.test(p) || /^\\\\/.test(p));

// A distro path is POSIX-absolute: one leading slash. A Windows path — drive or UNC — is the
// host's own: the results dir prune rewrites lives there, and handing it to the distro would
// leave the file in place. Callers that manipulate the path itself rather than asking the
// filesystem about it must keep the same spelling — `node:path` on Windows turns
// `/home/ubuntu/tree` into `C:\home\ubuntu\tree`, a path the distro has never heard of.
export const isDistroPath = (p) => typeof p === "string" && p.startsWith("/") && !p.startsWith("//");

// The requester cannot stat distro paths or walk their directories, so the filesystem
// questions prune asks are answered inside the distro: `test -e` for existence, one
// `du -sb` for a row's bytes, and `rm -rf` when reclaim frees a kept tree's build dir. All
// ride the same injected runner as the routed Git, so a probe that cannot run is reported,
// never mistaken for an empty or absent path.
function distroProbes(git, distro) {
  const run = (command, argv) => git(["wsl.exe", "-d", distro, "--", command, ...argv], null);
  return {
    // 0 = exists, 1 = absent, anything else = the probe could not run. Failure is read as
    // "exists" so a path is attempted (and the failure reported) rather than declared gone.
    exists: (p) => run("test", ["-e", p]).status !== 1,
    // `null` is unmeasurable — never a free zero for a worktree that is populated.
    size: (p) => {
      const r = run("du", ["-sb", "--", p]);
      const bytes = Number.parseInt(String(r.stdout ?? "").trim().split(/\s+/)[0], 10);
      return r.status === 0 && Number.isFinite(bytes) ? bytes : null;
    },
    // A removal the distro refuses throws, the same surface as a host `rmSync` refusal, so
    // the caller reports "could not reclaim" instead of counting a dir it did not free.
    remove: (p) => {
      const r = run("rm", ["-rf", "--", p]);
      if (r.status !== 0) throw new Error(`could not remove ${p} in ${distro}: ${r.stderr || `rm exited ${r.status}`}`);
    },
  };
}

// The deps plan() measured with, and the same ones execute() must destroy with. Handing
// back a plain `git`/`fs` when the run has no distro keeps every local caller unchanged.
export function wslDeps(resultsDir, git, fs, cfg) {
  const distro = wslDistroOf(fs, resultsDir, cfg);
  if (!distro) return { git, fs };
  const probes = distroProbes(git, distro);
  const exists = (p) => {
    let found = false;
    try { found = fs.existsSync(p); } catch { found = false; }
    return found || (remotePath(p) && probes.exists(p));
  };
  // The host is authoritative when it can see the path; otherwise a distro-only path is
  // removed where it lives. Both cases keep `rmSync`'s `{ recursive, force }` semantics.
  const remove = (p, opts) => {
    let found = false;
    try { found = fs.existsSync(p); } catch { found = false; }
    return (found || !isDistroPath(p)) ? fs.rmSync(p, opts) : probes.remove(p);
  };
  const routedFs = new Proxy(fs, {
    get(target, prop, receiver) {
      if (prop === "existsSync") return exists;
      if (prop === "sizeSync") return probes.size;
      if (prop === "rmSync") return remove;
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { git: runGit(git, distro), fs: routedFs };
}
