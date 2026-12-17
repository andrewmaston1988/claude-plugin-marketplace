// `swarm stop` — cooperative stop of a live run, and the recorded stop of a dead one.
// One command per module is the seam every sibling subcommand uses.
import { resolve, basename } from "node:path";
import { getConfig, enginePath, swarmHome } from "../src/config.mjs";
import { runLiveness, readRun, ALIVE_STATES } from "../src/runlog.mjs";
import { readLeafRecords } from "../src/leaf-records.mjs";
import { reapLeaves, reapAndLog, fallbackWarning, REAP_BUDGET_MS } from "../src/reap.mjs";
import { registeredForRun, makeGit, reposFromManifest } from "../src/prune.mjs";
import { formatKeptWorktrees, stopPath, appendRunLog, writeSummary, resultPath } from "../src/results.mjs";
import { addTokens, emptyTokens } from "../src/stream.mjs";
import { out, err } from "../src/ui.mjs";
import { hostId } from "../src/wsl/paths.mjs";
import { refreshForReader, stopWslRun } from "../src/wsl/client.mjs";
import { claimEngine, lockRefusal, migrationLockLive, migrationRefusal, releaseEngine, startLeaseRefresher } from "../src/engine-lock.mjs";
import { bindEngineClaim, unbindEngineClaim } from "../src/engine-claim-guard.mjs";
import { rollbackClaimDirs } from "../src/empty-chain.mjs";

// A distro name resolves without regard to case, so two spellings of one distro are one host.
const sameHost = (a, b) => a === b || (a.startsWith("wsl:") && b.startsWith("wsl:") && a.toLowerCase() === b.toLowerCase());

// Dead engine: no live process to signal, so the leaves it recorded are reaped here — a
// dead engine is the only chance to reach a tree it left running. The run-stop
// event + summary are the record — read straight from disk (readRun),
// mirroring the shape runPlan itself writes so every reader treats the two
// the same way.
async function recordDeadEngineStop(dir, cfg, { reap, abortedMs, heartbeatMs, _claimEngine = claimEngine, _startLeaseRefresher = startLeaseRefresher }) {
  const records = readLeafRecords(dir, { heartbeatMs }).records;
  // A pid means nothing on another host: reaping it here could end an unrelated process.
  const foreign = records.find((r) => r.host && !sameHost(r.host, hostId()));
  if (foreign) {
    err(`swarm: ${dir} — its leaves ran on ${foreign.host}, not ${hostId()}; stop it from there.`);
    return 1;
  }
  // Maintenance authority: the engine is dead, so its claim is ours (the stale takeover
  // clears a dead lock), and every write below needs it bound. The liveness read and this
  // claim are not one step, so an engine that appeared refuses it; the mover claims its
  // lease before its scan, so read again after the claim.
  const refuseMigrating = () => err(`swarm: ${migrationRefusal(swarmHome(), "no run dir may be written")}`);
  if (migrationLockLive(swarmHome(), { heartbeatMs })) {
    refuseMigrating();
    return 1;
  }
  const claimed = _claimEngine(dir, { heartbeatMs });
  if (!claimed.ok) {
    err(`swarm: ${lockRefusal(dir, claimed.pid, "recording the stop", { orphanPath: claimed.orphanPath })}`);
    return 1;
  }
  // The mover may have taken its lease between the read above and this claim: give the
  // claim back rather than write in a directory the mover is about to rename. If it
  // already renamed the dir away, claimEngine's mkdir recreated it — remove that empty chain.
  if (migrationLockLive(swarmHome(), { heartbeatMs })) {
    releaseEngine(dir, claimed.claim);
    rollbackClaimDirs(dir, { home: swarmHome(), created: claimed.created });
    refuseMigrating();
    return 1;
  }
  bindEngineClaim(dir, claimed.claim);
  let refresher;
  try {
    // Reaping, the run-stop log and the summary can outlast three heartbeats; without this
    // refresher a foreign host would judge the maintenance claim dead and take it over.
    refresher = _startLeaseRefresher(claimed.claim, { heartbeatMs });
    const reaped = records.length ? reapAndLog({ reap }, dir, records, { engineAlive: false, lastBeatMs: abortedMs, heartbeatMs }) : { killed: [], failure: null };
    appendRunLog(dir, { ts: new Date().toISOString(), event: "run-stop", reason: "dead-engine" });
    const run = readRun(dir);
    const tasks = run.tasks.map((t) => ({
      id: t.id,
      model: t.model,
      state: ALIVE_STATES.has(t.state) ? "failed:stopped" : t.state,
      durationMs: t.durationMs ?? null,
      tokens: t.tokens ?? null,
      resultPath: resultPath(dir, t.id),
    }));

    const fs = await import("node:fs");
    const { spawnSync } = await import("node:child_process");
    // Every repo the manifest named, not just the first: a run spanning two repos
    // leaves trees in both, and a dead engine is the only chance to record them.
    const git = makeGit(spawnSync);
    const worktreesKept = reposFromManifest(fs, dir)
      .filter((repo) => fs.existsSync(repo))
      .flatMap((repo) => registeredForRun(git, repo, dir, { cfg }).filter((r) => r.branch)
        .map((r) => ({ name: basename(r.path), branch: r.branch, path: r.path })));

    const summary = {
      started: run.startedMs ? new Date(run.startedMs).toISOString() : new Date().toISOString(),
      finished: new Date().toISOString(),
      stopped: true,
      stopReason: "dead-engine",
      tasks,
      blocked: run.tasks.filter((t) => t.state === "blocked").map((t) => t.id),
      worktreesKept,
      totalTokens: tasks.reduce((acc, t) => addTokens(acc, t.tokens || emptyTokens()), emptyTokens()),
    };
    writeSummary(dir, summary);
    const stopped = tasks.filter((t) => t.state === "failed:stopped").map((t) => t.id);
    const touched = reaped.killed.length ? `reaped ${[...new Set(reaped.killed.map((k) => k.id))].join(", ")} (pid ${reaped.killed.map((k) => k.pid).join(", ")})` : "no process touched";
    out(`swarm: ${dir} — engine appears dead (stale heartbeat, no summary). Recorded run-stop; ${touched}.`);
    if (reaped.failure) out(fallbackWarning(reaped.failure.ids, reaped.failure.reason));
    out(`marked failed:stopped: ${stopped.length ? stopped.join(", ") : "(none — every leaf had already settled)"}`);
    if (worktreesKept.length) {
      // The printer names the engine to run next; it is swarm.mjs whoever called this.
      out(formatKeptWorktrees(worktreesKept, { resultsDir: dir, engine: enginePath() }));
    }
    return 0;
  } finally {
    refresher?.stop?.();
    unbindEngineClaim(dir);
    releaseEngine(dir, claimed.claim);
  }
}

// reap is injectable so a test never kills a real process.
export async function cmdStop(rest, { reap = reapLeaves, _startLeaseRefresher = startLeaseRefresher, _claimEngine = claimEngine } = {}) {
  const dir = resolve(rest[0]);
  const cfg = getConfig();
  const heartbeatMs = Math.max(50, (cfg.heartbeatSecs ?? 15) * 1000);
  await refreshForReader(dir, err, { cfg });
  const live = runLiveness(dir, { heartbeatMs });
  if (live.finishedMs != null) { err(`swarm: ${dir} already finished — nothing to stop.`); return 1; }
  if (live.stoppedMs != null) { err(`swarm: ${dir} already stopped — nothing to stop.`); return 1; }
  if (live.abortedMs != null) return await recordDeadEngineStop(dir, cfg, { reap, abortedMs: live.abortedMs, heartbeatMs, _startLeaseRefresher, _claimEngine });

  let wsl;
  try {
    wsl = await stopWslRun(dir, { cfg });
  } catch (e) {
    err(`swarm: could not stop ${dir} — ${e.message}`);
    return 1;
  }
  if (!wsl) {
    const { writeFileSync } = await import("node:fs");
    writeFileSync(stopPath(dir), "");
  }
  const pollMs = heartbeatMs / 2;
  // Two beats to notice the stop file, plus the longest the engine can spend reaping.
  const waitMs = heartbeatMs * 2 + REAP_BUDGET_MS;
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, pollMs));
    if (wsl) await refreshForReader(dir, err, { cfg });
    const l = runLiveness(dir, { heartbeatMs });
    if (l.finishedMs != null || l.stoppedMs != null) {
      out(`swarm: ${dir} stopped.`);
      // The engine reaped its own leaves; when that fell back it logged whose descendants may remain.
      const { reapFailed } = readLeafRecords(dir);
      if (reapFailed.length) out(fallbackWarning(reapFailed));
      return 0;
    }
  }
  err(`swarm: engine did not respond within ${Math.round(waitMs / 1000)}s — if it is wedged, end its process and run stop again to record it.`);
  return 1;
}
