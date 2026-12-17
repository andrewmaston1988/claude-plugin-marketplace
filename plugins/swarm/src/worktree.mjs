import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { swarmHome } from "./config.mjs";
import { isUnderRoot } from "./roots.mjs";
import { addWorktree, timeoutMessage, gitRunAsync } from "./worktree-add.mjs";
import { makeCollect } from "./worktree-collect.mjs";
import { assertClaimHeld } from "./engine-claim-guard.mjs";
import { readTreeRecord, legacyTreeDirFor, writeTreeRecord } from "./worktree-record.mjs";
// The record store lives in worktree-record.mjs; every name stays exported from here.
export {
  treeRecordPath, readTreeRecord, listTreeRecords, legacyTreeDirFor, legacyTreeDirs,
  writeTreeRecord, removeTreeRecord, dropTreeRecord, sweepDeadTreeRecords,
} from "./worktree-record.mjs";

export const WORKTREE_ADD_TIMEOUT_MS = 180000;

// Core callers always pass `timeout`: snapshot calls pass a long one, and a silent timeout
// mid-checkout would leave a locked, half-populated tree. `env` merges over process.env;
// `input` feeds stdin. Output is unbounded, and `error` is the spawn error, if any.
export function git(args, cwd, { timeout, env, input }) {
  const r = spawnSync("git", args, {
    cwd, encoding: "utf8", windowsHide: true, timeout, input, maxBuffer: Infinity,
    env: env ? { ...process.env, ...env } : process.env,
  });
  return { status: r.status, stdout: (r.stdout || "").trim(), stderr: (r.stderr || "").trim(), timedOut: r.error?.code === "ETIMEDOUT", error: r.error };
}

// The sweep verdict lives in worktree-collect.mjs; the runner is injected here.
export const collect = makeCollect(git);

// Maps every ref-illegal sequence to "-". expandManifest names a child's tree `<node>~<child>`,
// and `git check-ref-format` rejects "~".
function sanitiseRef(name) {
  return String(name)
    .replace(/[~^:?*[\\\s]/g, "-")
    .replace(/\.\.+/g, "-")
    .replace(/@\{/g, "-")
    .replace(/(\.lock|\.)$/, "-");
}

// The one rule for a task's branch name: an explicit `branch` wins,
// else the worktree name under the configured prefix (and the run's `branchScope`
// for a default-private tree). Exported so the scheduler resolves `from` /
// `integrate` sources the same way prepareIsolation creates them — three copies
// of this formula is how they drift apart.
export function branchNameFor(task, cfg) {
  if (task.branchName) return task.branchName;
  const name = sanitiseRef(task.worktreeName || task.id);
  return `${cfg.worktreeBranchPrefix || "swarm/"}${task.branchScope ? task.branchScope + "/" : ""}${name}`;
}

// True when `path` is already a registered worktree of `repo` — the kept tree a prior
// failed/timed-out leaf left behind. `listMemo` (a Map) is valid only for a read-only
// resolution pass that creates and removes no trees; a caller that supplies one gets one
// SUCCESSFUL `git worktree list` per repo for that pass. A failed listing is never cached,
// so the next caller retries it. Worktree creation passes no memo (see prepareIsolation).
function isRegisteredWorktree(path, repo, { listMemo } = {}) {
  const key = (p) => (process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p)); // win32 case-fold
  let list = listMemo?.get?.(key(repo));
  if (list === undefined) {
    list = git(["worktree", "list", "--porcelain"], repo, { timeout: 60000 });
    if (list.status === 0) listMemo?.set?.(key(repo), list);
  }
  return list.status === 0 && list.stdout.split("\n").some((l) =>
    l.startsWith("worktree ") && key(l.slice("worktree ".length).trim()) === key(path));
}
// Tree paths use <treeRoot>/<encoded-project>/<run>/<name>; results stay in the run.
// Guards, prune, ask and CLI use this resolver so a moved root cannot split creation
// from cleanup.

// The scratch root: `treeRoot` when set, else <swarmHome>/.worktrees. Both the
// resolver and the consumers that only need the root (governance, discovery) call
// this rather than recomputing it.
export function treeRootFor(cfg, { env = process.env } = {}) {
  return resolve(cfg?.treeRoot || join(swarmHome(env), ".worktrees"));
}

// The data root for engine-chosen run dirs: <swarmHome>/output. Kept separate from
// the scratch root so a cleanup of trees can never reach run records. An explicit
// manifest `resultsDir` is resolved against the caller's cwd and stays wherever it
// points; this is only the default target.
export function outputRoot(home = swarmHome()) {
  return join(home, "output");
}
// The pre-upgrade runs root — read-only, but every reader unions it until the mover moves.
export function legacyRunsRoot(home = swarmHome()) { return join(home, "runs"); }
// Every results root that exists, new root first; readers never spell a root themselves.
export function readRoots(home = swarmHome()) { return [outputRoot(home), legacyRunsRoot(home)].filter(existsSync); }
// The pre-upgrade tree root: an unfiltered DEFINITION, so it classifies a recorded path even
// after the mover removes the root.
export function legacyTreeRoot(env = process.env) { return resolve(join(swarmHome(env), "worktrees")); }
const LEGACY_TREE_ROOTS_FORMAT = 'a JSON array of absolute paths, e.g. ["/home/x/.swarm/worktrees"]';
// SWARM_LEGACY_TREE_ROOTS: one JSON array of absolute legacy roots (the SWARM_LANDED_BASES
// encoding). A forwarded WSL process has SWARM_HOME at the mounted Windows home while its
// configured root expands inside the distro, so only this input reaches distro-local legacy
// trees. Malformed is refused, never silently dropped.
export function extraLegacyTreeRoots(env = process.env) {
  const raw = env?.SWARM_LEGACY_TREE_ROOTS;
  if (raw === undefined || raw === null || raw === "") return [];
  const fail = () => { throw new Error(`SWARM_LEGACY_TREE_ROOTS must be ${LEGACY_TREE_ROOTS_FORMAT}`); };
  let parsed;
  try { parsed = JSON.parse(raw); } catch { fail(); }
  if (!Array.isArray(parsed)) fail();
  if (!parsed.every((p) => typeof p === "string" && p && isAbsolute(p))) fail();
  return parsed.map((p) => resolve(p));
}
// The unfiltered legacy definitions; treeRootsFor filters them to the roots that exist.
export function legacyTreeRoots(cfg, { env = process.env } = {}) { return [legacyTreeRoot(env), ...extraLegacyTreeRoots(env)]; }
// Every tree root a reader must scan, existing only, configured first, deduped.
export function treeRootsFor(cfg, { env = process.env } = {}) {
  const seen = new Set();
  return [treeRootFor(cfg, { env }), ...legacyTreeRoots(cfg, { env })].map((r) => resolve(r)).filter((root) => {
    const key = process.platform === "win32" ? root.toLowerCase() : root;
    if (seen.has(key)) return false;
    seen.add(key);
    return existsSync(root);
  });
}
// The one remedy for a run name that holds history under both roots (or both WSL service
// keys): inspect, preserve, select explicitly, reconcile. The mover refuses this same
// state, so no caller may offer `swarm migrate-home` alone as the way out.
export const CONFLICT_REMEDY = "inspect each run (swarm status <dir>, swarm list), preserve both histories, pass the intended directory explicitly (an explicit resultsDir in the manifest, or name the run's directory on the command line), and reconcile the duplicate before retrying";
// One argument, quoted for the shell the operator will paste it into. On POSIX a double
// quote protects spaces and the backslash escapes `"`, `\`, `$` and a backtick; on Windows
// a doubled quote is the cmd/PowerShell spelling. A plain path is unchanged either way.
function shellQuote(value) {
  const text = String(value);
  return process.platform === "win32"
    ? `"${text.replace(/"/g, '""')}"`
    : `"${text.replace(/[\\"$`]/g, (c) => `\\${c}`)}"`;
}
// Render the shared remedy for a known pair: one runnable status command per directory,
// so the operator compares the two runs instead of filling in a placeholder.
export function conflictRemedy(dirs = []) {
  const commands = dirs.filter(Boolean).map((dir) => `swarm status ${shellQuote(dir)}`).join(" and ");
  return commands ? CONFLICT_REMEDY.replace("swarm status <dir>", () => commands) : CONFLICT_REMEDY;
}

// The one collision rule for a (project, name) under both results roots: the root that
// holds it wins even when the run dir is empty, an empty side never outvotes history, two
// populated sides are `{ conflict: [both] }`, and both empty resolve to output/. `null`
// when neither holds it. engine-lock.mjs is injected, never imported — that edge is a cycle.
export function runRootsFor(home = swarmHome(), project, name, { heartbeatMs, isSkeleton } = {}) {
  const candidates = [outputRoot(home), legacyRunsRoot(home)].map((root) => resolve(join(root, String(project), String(name))));
  const held = candidates.filter(existsSync);
  if (held.length === 0) return null;
  if (held.length === 1) return held[0];
  const populated = held.filter((dir) => !runDirEmpty(dir, { heartbeatMs, isSkeleton }));
  if (populated.length === 2) return { conflict: populated };
  return populated[0] ?? held[0];
}
// The one empty/skeleton-side rule: absent or entryless is empty; a skeleton only under
// the caller's injected verdict; unreadable is not. runRootsFor and the WSL service lookup
// both ask this, so resume and a forwarded re-run cannot disagree about which side survived.
export function runDirEmpty(dir, { heartbeatMs, isSkeleton, fs = { readdirSync } } = {}) {
  let entries;
  try { entries = fs.readdirSync(dir); } catch (err) { return err?.code === "ENOENT"; }
  return entries.length === 0 || Boolean(isSkeleton?.(dir, { heartbeatMs }));
}
// The <encoded-project>/<run> tail a tree path is built from, read off the END of resultsDir.
function runTail(resultsDir) {
  const dir = resolve(resultsDir);
  return [basename(dirname(dir)), basename(dir)];
}
// The ONE place a tree path is built: the record, a registered legacy <run>/wt-<name>, formula.
export function treeDirFor(resultsDir, name, cfg, { repo, env = process.env, listMemo } = {}) {
  const recorded = readTreeRecord(resultsDir, name);
  if (recorded?.path) {
    const path = resolve(recorded.path);
    // A legacy record survives only while its tree exists or git still holds it, classified
    // against the unfiltered definitions — after the mover removes worktrees/ a stale
    // `creating` record must not resurrect it.
    const legacyRecord = legacyTreeRoots(cfg, { env }).some((root) => isUnderRoot(path, root));
    if (!legacyRecord || existsSync(path) || (repo && isRegisteredWorktree(path, repo, { listMemo }))) return path;
  }
  const legacy = legacyTreeDirFor(resultsDir, name);
  if (repo && isRegisteredWorktree(legacy, repo, { listMemo })) return legacy;
  return resolve(join(treeRootFor(cfg, { env }), ...runTail(resultsDir), String(name)));
}
// <project>/<run> when `p` sits at least three segments under `root`, else null — the one
// inverse of the tree formula, shared by runOfTree and the branch-holder diagnostic.
function treeTailUnder(root, p) {
  if (!isUnderRoot(p, root)) return null;
  const parts = relative(root, p).split(sep);
  return parts.length >= 3 ? [parts[0], parts[1]] : null;
}
// treeDirFor's inverse: a tree under a tree root maps to <project>/<run> under the results
// root that actually HOLDS that run, falling back to outputRoot — never a literal
// <swarmHome>/runs. Anything outside a tree root is an in-run legacy tree, whose parent is the
// run dir. `runsRoot` pins one root (the mover's inventory); `treeRoot` pins the tree root.
export function runOfTree(path, cfg, { env = process.env, runsRoot, treeRoot } = {}) {
  const p = resolve(path);
  for (const root of treeRoot ? [resolve(treeRoot)] : [treeRootFor(cfg, { env }), ...legacyTreeRoots(cfg, { env })]) {
    const tail = treeTailUnder(root, p);
    if (!tail) continue;
    if (runsRoot) return resolve(join(resolve(runsRoot), ...tail));
    const home = swarmHome(env);
    const found = readRoots(home).map((r) => resolve(join(r, ...tail))).find((dir) => existsSync(dir));
    return found ?? resolve(join(outputRoot(home), ...tail));
  }
  return resolve(dirname(p));
}
// The run dirs that own a branch holder: both results roots are asked for its tail, because
// the holder may be a sibling under the other root. Both POPULATED is the same-name conflict
// resume refuses — a side holding only startup residue is not a competitor there either. An
// explicit resultsDir outside the swarm home reconstructs its own two-level root, but only
// when it exists.
function holderRunDirs(holder, cfg, resultsDir, { env = process.env, heartbeatMs, isSkeleton } = {}) {
  const p = resolve(holder);
  for (const root of [treeRootFor(cfg, { env }), ...legacyTreeRoots(cfg, { env })]) {
    const tail = treeTailUnder(root, p);
    if (!tail) continue;
    const home = swarmHome(env);
    // The one collision rule, not a second copy of it: an empty/skeleton side is ignored.
    const resolved = runRootsFor(home, tail[0], tail[1], { heartbeatMs, isSkeleton });
    if (typeof resolved === "string") return [resolved];
    if (resolved) return resolved.conflict;
    const dirs = [outputRoot(home), legacyRunsRoot(home)].map((r) => resolve(join(r, ...tail)));
    const explicit = resolve(join(dirname(dirname(resolve(resultsDir))), ...tail));
    return existsSync(explicit) ? [explicit] : [dirs[0]];
  }
  return [resolve(dirname(p))];
}


// Create — or re-enter — an isolated worktree for an implementation leaf:
//   git worktree add <treeDirFor(…)> -b <prefix><name> --no-track <base>
// The branch prefix comes from config — never hardcoded. On resend the leaf's
// worktree may already exist (kept on timeout for salvage): re-enter it so the
// partial diff survives and the leaf resumes in place, rather than 0s-failing on
// a re-create. `reset` (the --force redo) scrubs it back to the base first.
//
// `base` is REQUIRED — the run's pinned dispatch commit for this repo (run-bases.mjs),
// never a live HEAD read; defaulting it is how a caller silently keeps the old behaviour.
// `heartbeatMs`/`isSkeleton` are the effective lease and the injected startup-residue
// classifier, so the branch-holder diagnostic classifies a same-name pair exactly as resume.
// No `listMemo` here: creating a tree changes `git worktree list`, so a memo would be stale
// by the next leaf. The listing cache is for read-only resolution (treeDirFor's callers).
export async function prepareIsolation(task, cfg, resultsDir, { reset = false, addTimeoutMs, base, isCancelled, lockWindowMs, heartbeatMs, isSkeleton } = {}) {
  if (!(Number.isFinite(addTimeoutMs) && addTimeoutMs > 0)) throw new Error("prepareIsolation requires a positive addTimeoutMs");
  if (typeof base !== "string" || !base.trim()) {
    throw new Error("prepareIsolation requires the run's pinned base commit — reading the live HEAD here would cut the tree from a commit the run never saw");
  }
  const repo = task.originalCwd || task.cwd;
  // Ordered siblings sharing a name meet in one tree; without one, the task's
  // own id names a private tree.
  const name = task.worktreeName || task.id;
  const branch = branchNameFor(task, cfg);
  const path = treeDirFor(resultsDir, name, cfg, { repo });

  if (isRegisteredWorktree(path, repo)) {
    // A --force redo scrubs the kept partial work; a plain resend preserves it.
    if (reset) {
      git(["reset", "--hard", base], path, { timeout: 60000 });
      git(["clean", "-fd"], path, { timeout: 60000 });
    }
    // A follower starts from what its predecessor left, so its own collect()
    // diffstat covers its work alone rather than the whole chain's.
    const treeHead = git(["rev-parse", "HEAD"], path, { timeout: 60000 });
    // Re-entering a tree adopts its ref: `branch` is only the name this task would
    // have used had it created the tree, and a tree seeded by another node is on
    // that node's ref instead.
    const on = git(["rev-parse", "--abbrev-ref", "HEAD"], path, { timeout: 60000 });
    const reused = on.status === 0 && on.stdout && on.stdout !== "HEAD" ? on.stdout : branch;
    // Re-entering a tree the run has no record of (one kept by an earlier run, or a
    // legacy <run>/wt-<name>) is how the run ADOPTS it: from here on the record is
    // what resolves this name, whatever `treeRoot` is set to next.
    writeTreeRecord(resultsDir, { name, path, branch: reused, repo, state: "ready" });
    return {
      path, branch: reused, name, repo, resultsDir, reused: true,
      head: (!reset && treeHead.status === 0) ? treeHead.stdout : base,
    };
  }

  // Write-ahead, BEFORE the add: a crash between the two then leaves a record prune
  // can resolve, never a tree on disk that no one knows about. `state: "creating"`
  // means the add may or may not have finished — consumers must tolerate a path
  // that is not there.
  writeTreeRecord(resultsDir, { name, path, branch, repo, state: "creating" });

  // Whether this path predates the attempt is what tells a half-made tree (ours, safe
  // to delete) from a directory someone else owns (never deleted).
  const existedBefore = existsSync(path);
  // Cutting a tree is an engine action, so it runs under the bound fence like every
  // results write: a claim displaced between the write-ahead record and the add stops
  // here instead of creating a tree the successor has to reap. The add itself is not
  // held under the mutation mutex — it can run for the full add timeout, and the mutex is
  // for one write — so the record writes remain the commit points.
  assertClaimHeld(resultsDir);
  // LFS files stay pointers: smudging every object into every tree filled the disk.
  // A leaf that needs one runs `git lfs pull --include=<path>`.
  const { add, attempts, timeoutMs, cancelled } = await addWorktree({
    repo, path, branch, base, addTimeoutMs, env: { GIT_LFS_SKIP_SMUDGE: "1" },
    task, cfg, resultsDir, reset, git, existedBefore, isCancelled, lockWindowMs,
  });
  // A stop mid-add is not a failed add: the caller records it as stopped, not broken.
  if (cancelled) {
    throw Object.assign(new Error("the run was stopped while the worktree was being created"), { stopped: true });
  }
  if (add.status !== 0) {
    // A branch live in another worktree is not a retryable add failure: the message
    // git gives names the tree, and nothing else does. A run that re-enters a kept
    // tree from an earlier run (or two runs of one manifest sharing a branch) lands
    // here, and the raw "already used by worktree" reads as corruption.
    if (/already (used by|checked out at) worktree/i.test(add.stderr)) {
      const holder = add.stderr.match(/worktree at '([^']+)'/)?.[1];
      // The holder is the TREE; `swarm prune` takes the RUN dir that holds it. The holder
      // belongs to a sibling run, which may live under either results root, so resolve the
      // tail across both — never through the requesting run's root.
      const holderDirs = holder ? holderRunDirs(holder, cfg, resultsDir, { heartbeatMs, isSkeleton }) : null;
      if (holderDirs && holderDirs.length > 1) {
        const [a, b] = holderDirs.map((dir) => dir.replaceAll("\\", "/"));
        throw new Error(`branch '${branch}' is checked out in another worktree (${holder}) — its run is ambiguous: both ${a} and ${b} hold it — ${conflictRemedy([a, b])}`);
      }
      const runDir = holderDirs ? holderDirs[0].replaceAll("\\", "/") : null;
      throw new Error(
        `branch '${branch}' is checked out in another worktree${holder ? ` (${holder})` : ""} — ` +
        `finish or prune that run (swarm prune ${runDir || "…"}), or name a different branch/workspace`);
    }
    if (add.timedOut) {
      throw new Error(await timeoutMessage({ repo, task, attempts, timeoutMs, git: gitRunAsync }));
    }
    // A spawn error carries no stderr, so name it rather than printing an empty tail.
    throw new Error(`git worktree add failed for '${task.id}': ${add.stderr || add.error || "git exited without a message"}`);
  }

  writeTreeRecord(resultsDir, { name, path, branch, repo, state: "ready" });
  // `resultsDir` rides along so collect() can drop the record with the tree without
  // deriving the run dir back out of a path that now lives somewhere else entirely.
  return { path, branch, name, head: base, repo, resultsDir, reused: false };
}

// The live HEAD of `repo`'s checkout — the commit a run PINS at dispatch
// (run-bases.mjs). Null outside git.
export function repoHead(repo) {
  const r = git(["rev-parse", "HEAD"], repo, { timeout: 60000 });
  return r.status === 0 && r.stdout ? r.stdout : null;
}

// Fold sibling branches into one tree so a later leaf can carry on from the
// combined state. Deliberately NOT atomic: a conflicted merge is left in the
// tree with its markers, because the next link is a model that can read them
// and resolve. Failing the node instead would turn an ordinary conflict — the
// thing merges do — into a dead run needing operator rescue.
//
// The merge STOPS at the first conflict. A tree mid-merge rejects every later
// `git merge` at once, so carrying on would report branches that never landed.
// `pending` names what the next leaf must still merge once it resolves.
//
// The node owns the target tree: it creates it (or re-enters a kept one) rather
// than borrowing a tree a leaf is using, so nothing races.
export async function integrate(task, cfg, resultsDir, { repo: repoOverride, base, _git = git, heartbeatMs, isSkeleton } = {}) {
  const repo = repoOverride || task.originalCwd || task.cwd;
  const wt = await prepareIsolation({ ...task, originalCwd: repo }, cfg, resultsDir,
    { addTimeoutMs: WORKTREE_ADD_TIMEOUT_MS, base, heartbeatMs, isSkeleton });

  // A tree re-entered mid-merge would pin the earlier attempt's conflict paths on
  // the first source below, so refuse it rather than report a merge it never made.
  const inProgress = _git(["rev-parse", "-q", "--verify", "MERGE_HEAD"], wt.path, { timeout: 60000 });
  if (inProgress.status === 0) {
    throw new Error(`integrate '${task.id}': tree ${wt.path} has an unfinished merge from an earlier attempt — resolve and commit it, or abort it, before integrating`);
  }

  const sources = task.sources || [];
  const attempted = [];
  let conflict = null;
  let pending = [];
  for (let i = 0; i < sources.length; i++) {
    const src = sources[i];
    const m = _git(["merge", "--no-edit", src], wt.path, { timeout: 60000 });
    if (m.status === 0) { attempted.push(src); continue; }
    // Conflicted: keep the markers and the paths for the next leaf, and stop.
    // `git merge` has already staged what it could and left the rest marked.
    const conflicted = _git(["diff", "--name-only", "--diff-filter=U"], wt.path, { timeout: 60000 });
    const paths = conflicted.stdout
      ? conflicted.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) : [];
    if (!paths.length) {
      // Failed for a reason other than content conflict (missing ref, unrelated
      // histories) — surface it rather than pretending it merged.
      _git(["merge", "--abort"], wt.path, { timeout: 60000 });
      throw new Error(`integrate '${task.id}': cannot merge ${src}: ${m.stderr || m.stdout}`);
    }
    conflict = { branch: src, paths };
    pending = sources.slice(i + 1);
    break;
  }

  // Ancestry, not the input list: a fast-forward, an already-merged branch and a
  // real merge all read as merged; a conflicted one is not committed, so it does not.
  const merged = attempted.filter((src) => {
    const r = _git(["merge-base", "--is-ancestor", src, "HEAD"], wt.path, { timeout: 60000 });
    if (r.status === 0) return true;
    if (r.status === 1) return false;
    throw new Error(`integrate '${task.id}': cannot tell whether ${src} merged: ${r.stderr || r.stdout}`);
  });

  return {
    path: wt.path, branch: wt.branch, name: wt.name, repo,
    merged, conflicts: conflict ? conflict.paths : [], conflict, pending,
  };
}

// ---- Run scoping and cwd depth: what survives the snapshot tree's removal.

// 12 hex of sha1 over the resolved path: ref-safe whatever the path holds, short under a long
// Windows run home, and (unlike the encoded run-home name) collision-free. Scopes a derived
// branch to its run so a kept tree from an earlier run of the same manifest cannot block it.
export function runScopeKey(s) {
  const p = resolve(s);
  return createHash("sha1").update(process.platform === "win32" ? p.toLowerCase() : p).digest("hex").slice(0, 12);
}

// The checkout containing `cwd` — a linked worktree answers with itself — or null outside
// git. A writer's tree is cut from this checkout's HEAD, so its depth is measured from here.
export function checkoutToplevel(cwd) {
  const r = git(["rev-parse", "--show-toplevel"], cwd, { timeout: 60000 });
  return r.status === 0 && r.stdout ? r.stdout : null;
}

// The leaf sits at the same depth in its tree as in the live checkout, so cwd-relative prompt
// paths still resolve. This is every WRITER's cwd mapper, not a snapshot detail: without it a
// leaf that declared a subdirectory lands at the tree root instead.
//
// The mkdir is load-bearing for the same reason. A writer whose declared cwd is gitignored
// (build/, .claude/worktrees/x) has no such directory in the tree and cannot spawn without it.
export function treeCwd(tree, checkoutToplevel, originalCwd) {
  // No repo recorded means no depth to preserve, so the tree root IS the leaf's cwd. Only a
  // hand-built plan reaches this: normalisation sets checkoutToplevel on every writer, which is
  // what stops a real writer silently landing at its root.
  if (!checkoutToplevel) return tree;
  const rel = relative(checkoutToplevel, originalCwd);
  if (rel === ".." || rel.startsWith("../") || rel.startsWith("..\\") || isAbsolute(rel)) {
    throw new Error(`cwd ${originalCwd} is outside its repo ${checkoutToplevel} — a task with a tree must sit inside its checkoutToplevel`);
  }
  const p = join(tree, rel);
  mkdirSync(p, { recursive: true });
  return p;
}
