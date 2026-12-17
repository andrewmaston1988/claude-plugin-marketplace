// The distro half of `swarm migrate-home`: verify the requester's lease (or hold it
// standalone), claim the distro-local lock, refuse live distro engines, require an idle
// service, re-key the service store, then move the distro-local roots.
import { homedir } from "node:os";
import { join } from "node:path";

function readJson(fs, file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}

export function requesterSettings(io, requesterHome) {
  const cfg = readJson(io.fs, join(requesterHome, "config.json")) ?? {};
  const w = cfg.wsl && typeof cfg.wsl === "object" ? cfg.wsl : {};
  return { port: w.port ?? 7332, heartbeatMs: Math.max(50, (cfg.heartbeatSecs ?? 15) * 1000) };
}

export async function requireServiceIdle(io, settings, refuse) {
  let last = "no answer";
  for (let i = 0; i < (io.healthAttempts ?? 3); i++) {
    try {
      const health = await io.health({ port: settings.port, token: io.deps.readToken(settings.home) });
      if ((health?.live ?? 0) === 0) return;
      last = `the service reports ${health.live} live run(s)`;
    } catch (e) {
      last = `the service is unreachable on port ${settings.port} (${e.message})`;
    }
    if (i + 1 < (io.healthAttempts ?? 3)) await io.sleep(io.healthRetryMs ?? 50);
  }
  refuse(`the WSL service is not idle — ${last}. Run swarm service stop, then re-run swarm migrate-home.`);
}

export async function distroHalf(io, core) {
  const { deps, options } = io;
  const { refuse, claimOrRefuse, startRefresher, stopRefresher, verifyLease, inventory, moveTreeRoot, moveRunsRoot } = core;
  const ownHome = options.home ?? deps.swarmHome(options.env);
  const requesterArg = options.requesterHome ?? null;
  const requesterHome = requesterArg ? deps.winToWsl(requesterArg) : ownHome;
  const mounted = deps.wslToWin(ownHome) !== null;
  if (!requesterArg && !mounted) refuse(`SWARM_HOME=${ownHome} is not the mounted Windows home — run swarm migrate-home on Windows; it drives this half with the requester's lease.`);
  const localHome = options.distroHome ?? (requesterArg ? ownHome : join(homedir(), ".swarm"));
  const settings = requesterSettings(io, requesterHome);
  io.heartbeatMs = settings.heartbeatMs;
  const claims = { requester: null, local: null };
  // In driven mode the parent's lease is held on the mounted home, not refreshed here; it is
  // re-read between the root moves so a parent that died mid-migration stops this half too.
  const verifyParent = () => {
    if (!requesterArg) return;
    if (deps.migrationLockLive(requesterHome, { heartbeatMs: settings.heartbeatMs }) !== true) {
      refuse(`no live migrate lease on ${requesterHome} — the Windows half stopped; nothing further was renamed in the distro.`);
    }
  };
  try {
    if (requesterArg) {
      if (deps.migrationLockLive(requesterHome, { heartbeatMs: settings.heartbeatMs }) !== true) {
        refuse(`no live migrate lease on ${requesterHome} — run swarm migrate-home on Windows and let it drive this half.`);
      }
    } else {
      claims.requester = claimOrRefuse(io, requesterHome);
      startRefresher(io, claims.requester, settings.heartbeatMs);
    }
    claims.local = claimOrRefuse(io, localHome);
    startRefresher(io, claims.local, settings.heartbeatMs);
    inventory(io, deps.readRoots(localHome), join(localHome, "worktrees"));
    await requireServiceIdle(io, { port: settings.port, home: requesterHome }, refuse);
    verifyLease(io); verifyParent();
    deps.rekeyServiceRuns({
      root: deps.serviceRunsRoot(),
      oldRuns: deps.legacyRunsRoot(requesterHome),
      newRuns: deps.outputRoot(requesterHome),
    });
    verifyLease(io);
    const trees = await moveTreeRoot(io, join(localHome, "worktrees"), join(localHome, ".worktrees"));
    verifyLease(io); verifyParent();
    const runs = await moveRunsRoot(io, deps.legacyRunsRoot(localHome), deps.outputRoot(localHome));
    io.out(`distro runs/ → output/: ${runs}`);
    io.out(`distro worktrees/ → .worktrees/: ${trees}`);
    return { code: 0 };
  } finally {
    // Local first, then the requester's; the parent never takes a distro-local lock.
    for (const entry of [...io.refreshers].reverse()) stopRefresher(io, entry);
    io.refreshers = [];
    for (const claim of [claims.local, claims.requester]) {
      if (claim) { try { deps.releaseMigrationLock(claim); } catch { /* lost claim no-op */ } }
    }
  }
}
