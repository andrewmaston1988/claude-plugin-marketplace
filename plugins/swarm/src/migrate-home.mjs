// `swarm migrate-home` — move the pre-upgrade stores under a leased lock. The order is
// the contract: claim `<home>/.migrate.lock`, keep it fresh, scan (claims, heartbeats, old
// trees), then rename `runs/` → `output/` and `worktrees/` → `.worktrees/` — one rename
// when the destination is absent, an entry merge when a post-upgrade dispatch made it.
// Nothing is copied or recursively deleted; every exit releases under the caller's check.
import {
  closeSync, existsSync, fstatSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync,
  rmdirSync, statSync, unlinkSync, writeSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { distroHalf, requireServiceIdle } from "./migrate-home-distro.mjs";
import * as engineLock from "./engine-lock.mjs";
import { MUTATION_LOCK } from "./engine-claim-guard.mjs";
import {
  LOCK_SCRATCH_STALE_MS, classifyStaleClaims, lockScratchKind, readLockFile, sweepLockScratch, takeOverLock,
} from "./lock-file.mjs";
import * as worktreeMod from "./worktree.mjs";
import * as resultsMod from "./results.mjs";
import { runLiveness } from "./runlog.mjs";
import * as pruneDiscover from "./prune-discover.mjs";
import * as pruneMod from "./prune.mjs";
import * as configMod from "./config.mjs";
import * as runDirs from "./wsl/run-dirs.mjs";
import * as pathsMod from "./wsl/paths.mjs";
import * as distroMod from "./wsl/distro.mjs";
import * as pluginCopy from "./wsl/plugin-copy.mjs";
import { PROTOCOL } from "./wsl/service.mjs";
import { WSL_RECORD } from "./wsl-record.mjs";
import { isUnderRoot } from "./roots.mjs";
import { out as defaultOut, err as defaultErr } from "./ui.mjs";

const MIGRATE_LOCK = ".migrate.lock";
// Startup residue that is preserved, never discarded: it belongs to the surviving run.
const PRESERVED = ["bases.json", "manifest.json", "run.log", WSL_RECORD];

class MoverError extends Error {}

const refuse = (message) => { throw new MoverError(message); };
// The shared lock primitives run through this adapter too: publishing and restoring a
// displaced claim needs the open/fstat/write/close handle, not a nine-method subset.
export function realFs() {
  return {
    existsSync, readdirSync, readFileSync, statSync, mkdirSync, renameSync, rmdirSync, unlinkSync,
    linkSync, openSync, fstatSync, writeSync, closeSync,
  };
}

// Every dependency from another module. A test overrides the ones its scenario exercises;
// `undefined` only matters where the code path uses it.
function buildDeps(overrides = {}) {
  return {
    claimMigrationLock: engineLock.claimMigrationLock, migrationLockLive: engineLock.migrationLockLive,
    refreshMigrationLock: engineLock.refreshMigrationLock, startLeaseRefresher: engineLock.startLeaseRefresher,
    releaseMigrationLock: engineLock.releaseMigrationLock, engineLive: engineLock.engineLive,
    engineAlive: engineLock.engineAlive,
    unstartedRunSkeleton: engineLock.unstartedRunSkeleton, readRoots: worktreeMod.readRoots,
    outputRoot: worktreeMod.outputRoot, legacyRunsRoot: worktreeMod.legacyRunsRoot,
    legacyTreeRoot: worktreeMod.legacyTreeRoot,
    runOfTree: worktreeMod.runOfTree, listTreeRecords: worktreeMod.listTreeRecords,
    heldTrees: pruneDiscover.heldTrees, worktreeList: pruneDiscover.worktreeList, makeGit: pruneMod.makeGit,
    readHeartbeat: resultsMod.readHeartbeat, runLiveness,
    wslSettings: configMod.wslSettings, swarmHome: configMod.swarmHome, getConfig: configMod.getConfig,
    resolveServiceRun: runDirs.resolveServiceRun, rekeyServiceRuns: runDirs.rekeyServiceRuns,
    serviceRunsRoot: runDirs.serviceRunsRoot, winToWsl: pathsMod.winToWsl, wslToWin: pathsMod.wslToWin,
    hostId: pathsMod.hostId,
    readToken: distroMod.readToken, shq: distroMod.shq,
    pluginDir: pluginCopy.PLUGIN_DIR, pluginIdentity: pluginCopy.pluginIdentity,
    ...overrides,
  };
}

const claimOf = (r) => {
  if (r && r.ok === true) return { ok: true, claim: r.claim ?? r };
  if (r && (r.path || r.claim)) return { ok: true, claim: r.claim ?? r };
  return { ok: false, owner: r?.owner ?? r, orphanPath: r?.orphanPath ?? null };
};

function ownerText(owner) {
  const host = owner?.host ?? owner?.owner?.host;
  const pid = owner?.pid ?? owner?.owner?.pid;
  const age = owner?.mtimeMs ? `, ${Math.round((Date.now() - owner.mtimeMs) / 1000)}s old` : "";
  return `${host ?? "an unknown host"}${pid ? ` pid ${pid}` : ""}${age}`;
}
const entriesOf = (fs, dir) => { try { return fs.readdirSync(dir); } catch { return []; } };
const dirsUnder = (fs, dir) => {
  try { return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); } catch { return []; }
};
const isEmptyDir = (fs, dir) => entriesOf(fs, dir).length === 0;
function readJson(fs, file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}
// The Windows race: a rename against a concurrent reader throws EPERM/EBUSY. Retry, then
// refuse naming the paths rather than leaving a half-merged estate.
async function renameRetry(io, from, to) {
  for (let i = 0; ; i++) {
    verifyLease(io);
    try { io.fs.renameSync(from, to); return; }
    catch (e) {
      if ((e.code !== "EPERM" && e.code !== "EBUSY") || i >= io.retries) {
        refuse(`could not rename ${from} → ${to} (${e.code ?? e.message}) — a reader still holds it; re-run swarm migrate-home.`);
      }
      await io.sleep(io.retryMs);
    }
  }
}
// An emptied directory is removed with rmdir only, bottom-up. A non-empty one stays.
function pruneEmpty(fs, dir) {
  for (const name of dirsUnder(fs, dir)) pruneEmpty(fs, join(dir, name));
  try { fs.rmdirSync(dir); } catch { /* non-empty, or already gone */ }
}
// `runs/` → `output/`: one rename when the destination is absent, otherwise merge each
// project and each run whose name is free.
async function moveRunsRoot(io, src, dest) {
  const { fs } = io;
  if (!fs.existsSync(src)) return "already migrated";
  if (!fs.existsSync(dest)) { await renameRetry(io, src, dest); return "renamed"; }
  for (const project of dirsUnder(fs, src)) {
    const from = join(src, project);
    const to = join(dest, project);
    if (!fs.existsSync(to)) { await renameRetry(io, from, to); continue; }
    for (const run of dirsUnder(fs, from)) {
      const srcRun = join(from, run);
      const destRun = join(to, run);
      if (!fs.existsSync(destRun)) await renameRetry(io, srcRun, destRun);
      else await mergeRun(io, srcRun, destRun);
    }
    pruneEmpty(fs, from);
  }
  pruneEmpty(fs, src);
  return "merged";
}
// The one empty/skeleton-side rule, shared with resume and the WSL resolver; only the
// injected fs and classifier differ, and a throwing classifier still reads as "not a
// skeleton" so the mover refuses rather than discards.
function skeletonish(io, dir) {
  return worktreeMod.runDirEmpty(dir, {
    heartbeatMs: io.heartbeatMs,
    isSkeleton: (d, opts) => { try { return io.deps.unstartedRunSkeleton?.(d, opts) === true; } catch { return false; } },
    fs: io.fs,
  });
}
// The skeleton's dead claim is broken with the shared takeover: rename to a private name,
// prove the moved file is the one judged, then unlink — never an unlink of whatever is at
// the path now. A displaced claim that cannot be put back stays under the scratch name the
// skeleton scan recognises, and the refusal names it.
function clearDeadLock(io, lock) {
  const { fs } = io;
  const before = readLockFile(lock, fs);
  const taken = takeOverLock(lock, before, { fs });
  if (taken.cleared || taken.retry) return;
  refuse(taken.orphaned
    ? `${lock} changed while it was being cleared and its displaced claim could not be restored — the claim is preserved at ${taken.stalePath}; confirm no writer is running for ${dirname(lock)}, restore that file, then re-run swarm migrate-home.`
    : `${lock} changed while it was being cleared — re-run swarm migrate-home.`);
}
// Startup residue is preserved, never discarded: rename into the survivor when it lacks
// the file, unlink only a byte-identical copy, refuse when both copies differ.
async function mergePreserved(io, fromDir, toDir) {
  for (const name of PRESERVED) {
    const from = join(fromDir, name), to = join(toDir, name);
    if (!io.fs.existsSync(from)) continue;
    if (!io.fs.existsSync(to)) { await renameRetry(io, from, to); continue; }
    if (io.fs.readFileSync(from, "utf8") === io.fs.readFileSync(to, "utf8")) { io.fs.unlinkSync(from); continue; }
    refuse(`both ${from} and ${to} hold ${name} and they differ — inspect each, keep the copy that matters, then re-run swarm migrate-home.`);
  }
}
// Only `.gitignore`, an empty results/, a dead engine.lock and an abandoned publish temp are
// cleared; anything else — a preserved displaced claim above all — means inspect it by hand.
// The emptied dir itself is rmdir'd, never recursively removed.
function cleanResidue(io, dir) {
  const { fs } = io;
  const gitignore = join(dir, ".gitignore");
  if (fs.existsSync(gitignore)) fs.unlinkSync(gitignore);
  const results = join(dir, "results");
  if (fs.existsSync(results)) {
    if (!isEmptyDir(fs, results)) refuse(`${dir} holds results — it is not an unstarted run; inspect it before moving.`);
    fs.rmdirSync(results);
  }
  const lock = join(dir, "engine.lock");
  if (fs.existsSync(lock)) clearDeadLock(io, lock);
  const mutex = join(dir, MUTATION_LOCK);
  if (fs.existsSync(mutex)) clearDeadMutex(io, mutex);
  sweepLockScratch(dir, { fs });
}

// The mutation mutex is a hard lock: it is cleared only on proof its holder cannot resume —
// a same-host line whose pid the probe reports gone. A foreign, pid-less or live holder
// refuses, naming the documented manual deletion.
function clearDeadMutex(io, lock) {
  const owner = readLockFile(lock, io.fs);
  const pid = owner?.pid ?? null;
  const host = owner?.host ?? null;
  const self = io.deps.hostId?.() ?? null;
  if (!owner || pid === null || !self || host !== self || io.deps.engineAlive?.(pid) !== false) {
    refuse(`${lock} is held by an owner that cannot be proven dead — confirm no engine is running for ${dirname(lock)}, then delete ${lock} and re-run swarm migrate-home.`);
  }
  clearDeadLock(io, lock);
}

// A displaced claim beside either side is unresolved for the source and the destination
// alike: the mover validates both before it moves a preserved file, so the refusal cannot
// come after half the merge has happened.
function assertNoStrandedClaims(io, dir) {
  const { stranded, active } = classifyStaleClaims(dir, { fs: io.fs, isAlive: io.deps.engineAlive });
  if (stranded.length) {
    refuse(`${dir} holds a displaced lock claim (${stranded.join(", ")}) — confirm no writer is running for it, restore the claim, then re-run swarm migrate-home.`);
  }
  if (active.length) {
    refuse(`${dir} has an in-flight lock takeover (${active.join(", ")}) — retry swarm migrate-home in a moment.`);
  }
}
function clearSkeleton(io, dir) {
  assertNoStrandedClaims(io, dir);
  cleanResidue(io, dir);
  const left = entriesOf(io.fs, dir);
  if (left.length && left.every((name) => lockScratchKind(name) === "temp")) {
    const paths = left.map((name) => join(dir, name));
    const now = Date.now();
    const stuck = paths.filter((p) => {
      try { return now - io.fs.statSync(p).mtimeMs >= LOCK_SCRATCH_STALE_MS; } catch { return false; }
    });
    if (stuck.length) {
      refuse(`${dir} holds an aged publication temp (${stuck.join(", ")}) that could not be removed — close any process holding a handle or fix permissions, then re-run swarm migrate-home.`);
    }
    const wait = Math.round(LOCK_SCRATCH_STALE_MS / 1000);
    refuse(`${dir} holds a publication temp (${paths.join(", ")}) from a writer that may still be running — wait ${wait} s for it to age out, then re-run swarm migrate-home.`);
  }
  if (left.length) refuse(`${dir} holds ${left.join(", ")} — it is not an unstarted run; inspect it before moving.`);
  io.fs.rmdirSync(dir);
}
async function mergeRun(io, srcRun, destRun) {
  const srcSk = skeletonish(io, srcRun), destSk = skeletonish(io, destRun);
  if (!srcSk && !destSk) {
    refuse(`both ${srcRun} and ${destRun} hold a run — ${worktreeMod.conflictRemedy([srcRun, destRun])}.`);
  }
  assertNoStrandedClaims(io, srcRun);
  assertNoStrandedClaims(io, destRun);
  if (destSk && !srcSk) {
    await mergePreserved(io, destRun, srcRun);
    clearSkeleton(io, destRun);
    await renameRetry(io, srcRun, destRun);
    return;
  }
  await mergePreserved(io, srcRun, destRun);
  if (srcSk) clearSkeleton(io, srcRun);
  // The destination survives and now holds the preserved files, so it is only cleaned —
  // but both sides were validated for a stranded claim before anything moved.
  if (destSk) cleanResidue(io, destRun);
}
// `worktrees/` → `.worktrees/`: the same rule one level deeper.
async function moveTreeRoot(io, src, dest) {
  const { fs } = io;
  if (!fs.existsSync(src)) return "already migrated";
  if (!fs.existsSync(dest)) { await renameRetry(io, src, dest); return "renamed"; }
  for (const project of dirsUnder(fs, src)) {
    const pFrom = join(src, project);
    const pTo = join(dest, project);
    if (!fs.existsSync(pTo)) { await renameRetry(io, pFrom, pTo); continue; }
    for (const run of dirsUnder(fs, pFrom)) {
      const rFrom = join(pFrom, run);
      const rTo = join(pTo, run);
      if (!fs.existsSync(rTo)) { await renameRetry(io, rFrom, rTo); continue; }
      for (const leaf of dirsUnder(fs, rFrom)) {
        const lFrom = join(rFrom, leaf);
        const lTo = join(rTo, leaf);
        if (!fs.existsSync(lTo)) { await renameRetry(io, lFrom, lTo); continue; }
        if (isEmptyDir(fs, lFrom)) { fs.rmdirSync(lFrom); continue; }
        if (isEmptyDir(fs, lTo)) { fs.rmdirSync(lTo); await renameRetry(io, lFrom, lTo); continue; }
        refuse(`${lFrom} and ${lTo} both hold a tree — reconcile one before re-running swarm migrate-home.`);
      }
      pruneEmpty(fs, rFrom);
    }
    pruneEmpty(fs, pFrom);
  }
  pruneEmpty(fs, src);
  return "merged";
}
// A run dir's live-engine verdict: the claim (`engineLive`), then the local heartbeat rule
// with `readHeartbeat` FIRST — no heartbeat file means not live, so an unstarted skeleton's
// null terminal fields are never read as a running engine.
function refuseIfLive(io, dir) {
  const { deps, heartbeatMs } = io;
  let claimed = false;
  try { claimed = deps.engineLive?.(dir, { heartbeatMs }) === true; } catch { claimed = true; }
  let hb = null;
  try {
    if (claimed) hb = true;
    else hb = deps.readHeartbeat(dir);
  } catch { hb = true; }
  if (!hb) return;
  let live;
  try { live = deps.runLiveness(dir, { heartbeatMs }); } catch { live = null; }
  if (claimed || !live || (live.finishedMs == null && live.stoppedMs == null && live.abortedMs == null)) {
    refuse(`${dir} has a live engine — run swarm stop ${dir}; if the pid was reused and stop cannot end it, confirm no engine is running for that results dir and delete ${join(dir, "engine.lock")} (docs/results-and-recovery.md). Then re-run swarm migrate-home.`);
  }
}
function listRunDirs(fs, root) {
  const runs = [];
  for (const project of dirsUnder(fs, root)) {
    for (const name of dirsUnder(fs, join(root, project))) runs.push({ root, dir: join(root, project, name) });
  }
  return runs;
}
// A run still holding a tree under the OLD root refuses the move: prune is the remedy, and
// a registration no run can claim gets the exact `git worktree remove` command.
function refuseOldTrees(io, runDir, oldTreeRoot, listMemo = null) {
  const { deps } = io;
  let held = [];
  try {
    held = deps.heldTrees?.(runDir, {
      cfg: { treeRoot: oldTreeRoot },
      within: [oldTreeRoot],
      heartbeatMs: io.heartbeatMs,
      isSkeleton: deps.unstartedRunSkeleton,
    }) ?? [];
  } catch (e) {
    refuse(`could not inventory ${runDir}: ${e.message} — nothing was renamed.`);
  }
  if (held.length) {
    refuse(`${runDir} still holds ${held.length} worktree${held.length === 1 ? "" : "s"} under the old tree root — run swarm prune ${runDir}, then re-run swarm migrate-home.`);
  }
  for (const repo of reposOfRun(io, runDir)) {
    // A deleted historical repo (removed worktree, ephemeral WSL snapshot) cannot hold a
    // live git registration; an existing dir that fails git still refuses below.
    if (!io.fs.existsSync(repo)) continue;
    const rows = deps.worktreeList(deps.git, repo, listMemo);
    if (rows === null) refuse(`git worktree list did not answer in ${repo} — nothing was renamed; check the repository and re-run swarm migrate-home.`);
    for (const row of rows ?? []) {
      const p = resolve(row.path);
      if (!isUnderRoot(p, oldTreeRoot) && !isUnderRoot(p, runDir)) continue;
      const mapped = deps.runOfTree(p, { treeRoot: oldTreeRoot }, { runsRoot: dirname(dirname(runDir)) });
      if (resolve(mapped) !== resolve(runDir)) continue;
      refuse(`${runDir} still has a registered tree ${p} under the old layout — run swarm prune ${runDir}; if no run can claim it, git -C ${repo} worktree remove --force ${p}. Then re-run swarm migrate-home.`);
    }
  }
}
function reposOfRun(io, dir) {
  const { deps, fs } = io;
  const repos = new Set();
  const bases = readJson(fs, join(dir, "bases.json"));
  if (bases && typeof bases === "object") for (const repo of Object.keys(bases)) repos.add(repo);
  for (const rec of deps.listTreeRecords?.(dir) ?? []) if (typeof rec?.repo === "string" && rec.repo) repos.add(rec.repo);
  const manifest = readJson(fs, join(dir, "manifest.json"));
  for (const cwd of [manifest?.cwd, ...(Array.isArray(manifest?.tasks) ? manifest.tasks.map((t) => t?.cwd) : [])]) {
    if (typeof cwd === "string" && cwd) repos.add(cwd);
  }
  return [...repos];
}
// The worker keeps the lease alive while a synchronous git call blocks; these between-step
// refreshes are the second signal for the steps the main thread does run.
function inventory(io, roots, oldTreeRoot) {
  const listMemo = new Map();
  for (const root of roots) {
    for (const { dir } of listRunDirs(io.fs, root)) {
      verifyLease(io);
      refuseIfLive(io, dir);
      refuseOldTrees(io, dir, oldTreeRoot, listMemo);
    }
  }
}
function claimOrRefuse(io, lockHome) {
  const result = claimOf(io.deps.claimMigrationLock(lockHome, { heartbeatMs: io.heartbeatMs }));
  if (!result.ok) {
    if (result.orphanPath) {
      refuse(`${join(lockHome, MIGRATE_LOCK)} has an unrestorable displaced lock claim (${result.orphanPath}) — confirm no migration is running, restore or remove ${result.orphanPath}, then re-run swarm migrate-home.`);
    }
    refuse(`${join(lockHome, MIGRATE_LOCK)} is held by ${ownerText(result.owner)} — a migration is already running; re-run swarm migrate-home when it finishes.`);
  }
  return result.claim;
}
function startRefresher(io, claim, heartbeatMs) {
  if (typeof io.deps.startLeaseRefresher !== "function") return;
  try {
    const r = io.deps.startLeaseRefresher(claim, { heartbeatMs });
    if (r) io.refreshers.push({ handle: claim, heartbeatMs, r });
  } catch { /* the between-step refresh below still checks the handle */ }
}
function stopRefresher(io, entry) {
  try { entry?.r?.stop?.(); } catch { /* already stopped */ }
}
// Re-verify every held lease before an irreversible step: the worker must not have lost
// the inode, and the handle's own inode/line must still be the canonical file.
function verifyLease(io) {
  for (const { handle, heartbeatMs, r } of io.refreshers) {
    const lost = typeof r?.lost === "function" ? r.lost() === true : r?.lost === true;
    let refreshed = true;
    if (typeof io.deps.refreshMigrationLock === "function") {
      try { refreshed = io.deps.refreshMigrationLock(handle, { heartbeatMs }) !== false; } catch { refreshed = false; }
    }
    if (lost || !refreshed) refuse("the migrate lease was taken over — another migration holds the lock; nothing further was renamed.");
  }
}
async function defaultHealth({ port, token }) {
  const res = await globalThis.fetch(`http://127.0.0.1:${port}/${PROTOCOL}/health`,
    { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(2_000) });
  if (!res.ok) throw new Error(`health answered ${res.status}`);
  return await res.json();
}
// The Windows half: lock, inventory, idle service, the two local moves, then the distro half.
async function localHalf(io) {
  const { deps, options } = io;
  const home = options.home ?? deps.swarmHome(options.env);
  const cfg = options.cfg ?? deps.getConfig();
  io.heartbeatMs = options.heartbeatMs ?? Math.max(50, (cfg.heartbeatSecs ?? 15) * 1000);
  const wsl = deps.wslSettings(cfg);
  const claim = claimOrRefuse(io, home);
  startRefresher(io, claim, io.heartbeatMs);
  try {
    inventory(io, deps.readRoots(home), join(home, "worktrees"));
    if (wsl) await requireServiceIdle(io, { port: wsl.port, home }, refuse);
    verifyLease(io);
    const runs = await moveRunsRoot(io, deps.legacyRunsRoot(home), deps.outputRoot(home));
    verifyLease(io);
    const trees = await moveTreeRoot(io, join(home, "worktrees"), join(home, ".worktrees"));
    io.out(`runs/ → output/: ${runs}`);
    io.out(`worktrees/ → .worktrees/: ${trees}`);
    if (!wsl) { io.out("local-only (no WSL service configured)"); return { code: 0 }; }
    verifyLease(io);
    return { code: await driveDistro(io, { home, wsl }) };
  } finally {
    for (const entry of [...io.refreshers].reverse()) stopRefresher(io, entry);
    io.refreshers = [];
    try { deps.releaseMigrationLock(claim); } catch { /* a lost claim is the one no-op */ }
  }
}
async function driveDistro(io, { home, wsl }) {
  const { deps, options } = io;
  // `$HOME` must expand in the distro shell; single-quoting it via `shq` passes a literal `$HOME`.
  let quotedEntry;
  if (options.distroEntry) {
    quotedEntry = deps.shq(options.distroEntry);
  } else {
    let version;
    try { version = options.pluginVersion ?? deps.pluginIdentity?.(deps.pluginDir); } catch { version = null; }
    quotedEntry = version ? `"$HOME"/${deps.shq(`.swarm/plugin/${version}/scripts/swarm.mjs`)}` : null;
  }
  if (!quotedEntry) refuse("could not locate the distro plugin copy — run swarm service install, then re-run swarm migrate-home.");
  const script = `SWARM_HOME="$HOME/.swarm" exec ${deps.shq(options.distroNode ?? "node")} ${quotedEntry} migrate-home --distro --requester-home ${deps.shq(home)}`;
  const result = await deps.wslRun({ distro: wsl.distro, script });
  if ((result?.status ?? 1) !== 0) {
    io.err(`swarm: the distro half failed — ${(result?.stderr || result?.error?.message || `exit ${result?.status}`).trim()}`);
    return result?.status || 1;
  }
  if (result.stdout?.trim()) io.out(result.stdout.trim());
  return 0;
}
/** The core, with every seam injectable. Returns `{ code }`; refusals print to `err`. */
export async function migrateHome(options = {}) {
  const fs = options.fs ?? realFs();
  const deps = buildDeps(options.deps);
  if (!deps.git && typeof deps.makeGit === "function") {
    deps.git = deps.makeGit(options.spawnSync ?? (await import("node:child_process")).spawnSync);
  }
  const io = {
    options, deps, fs,
    out: options.out ?? defaultOut,
    err: options.err ?? defaultErr,
    sleep: options.sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms))),
    retries: options.retries ?? 5,
    retryMs: options.retryMs ?? 50,
    health: options.fetchHealth ?? defaultHealth,
    healthAttempts: options.healthAttempts ?? 3,
    healthRetryMs: options.healthRetryMs ?? 50,
    heartbeatMs: null,
    refreshers: [],
  };
  if (options.wslRun) deps.wslRun = options.wslRun;
  else if (!deps.wslRun) deps.wslRun = defaultWslRun(options.spawnSync);
  try {
    return await (options.distro
      ? distroHalf(io, { refuse, claimOrRefuse, startRefresher, stopRefresher, verifyLease, inventory, moveTreeRoot, moveRunsRoot })
      : localHalf(io));
  } catch (e) {
    io.err(`swarm: ${e.message}`);
    return { code: 1 };
  }
}
function defaultWslRun(spawnSync) {
  return async ({ distro, script }) => {
    const spawn = spawnSync ?? (await import("node:child_process")).spawnSync;
    const r = spawn("wsl.exe", ["-d", distro, "--exec", "bash", "-lc", script], { encoding: "utf8", windowsHide: true });
    return { status: r.status, stdout: r.stdout ?? "", stderr: r.error ? r.error.message : (r.stderr ?? "") };
  };
}
/** `swarm migrate-home [--distro] [--requester-home <winHome>]`. */
export async function cmdMigrateHome(rest = [], { usage } = {}) {
  const distro = rest.includes("--distro");
  const at = rest.indexOf("--requester-home");
  const requesterHome = at >= 0 ? rest[at + 1] : undefined;
  let bad = false;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--distro") continue;
    if (a === "--requester-home" && i + 1 < rest.length && !rest[i + 1].startsWith("--")) { i++; continue; }
    bad = true;
  }
  if (bad) { defaultErr(usage ?? "swarm: migrate-home: bad arguments"); return 1; }
  const { code } = await migrateHome({ distro, requesterHome });
  return code;
}
