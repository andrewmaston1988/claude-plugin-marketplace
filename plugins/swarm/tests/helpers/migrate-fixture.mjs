// The mover's shared test fixture: a temp home, file helpers, a complete fake dependency
// set (a test overrides only the seam it exercises) and one `run` that wires them.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { migrateHome } from "../../src/migrate-home.mjs";

export const home = () => mkdtempSync(join(tmpdir(), "migrate-home-"));
export const w = (file, text) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); };
export const read = (file) => readFileSync(file, "utf8");

export function fakes(overrides = {}) {
  const calls = { claims: [], releases: [], refreshers: [], rekeys: [] };
  const deps = {
    readRoots: (h) => [join(h, "output"), join(h, "runs")].filter(existsSync),
    engineLive: () => false, readHeartbeat: () => null,
    runLiveness: () => ({ finishedMs: null, stoppedMs: null, abortedMs: null }),
    hostId: () => "test-host", engineAlive: () => false,
    heldTrees: () => [], worktreeList: () => [], listTreeRecords: () => [], runOfTree: (p) => dirname(p),
    unstartedRunSkeleton: () => false,
    claimMigrationLock: (h) => { calls.claims.push(h); return { ok: true, claim: { path: join(h, ".migrate.lock"), ino: 1, line: "line" } }; },
    startLeaseRefresher: (claim) => { calls.refreshers.push(["start", claim.path]); return { stop() { calls.refreshers.push(["stop", claim.path]); }, lost: () => false }; },
    releaseMigrationLock: (claim) => calls.releases.push(claim.path), refreshMigrationLock: () => true,
    wslSettings: () => null, readToken: () => "tok", serviceRunsRoot: () => "/service",
    rekeyServiceRuns: (o) => calls.rekeys.push(o), winToWsl: (p) => p,
    wslToWin: (p) => (p.startsWith("/mnt/") ? "C:\\" : null), migrationLockLive: () => true,
    swarmHome: (env) => env.SWARM_HOME, getConfig: () => ({}), makeGit: () => () => ({ status: 0, stdout: "" }),
    ...overrides,
  };
  return { deps, calls };
}

export async function run(h, opts = {}) {
  const { deps, calls } = fakes(opts.deps);
  const out = [], err = [];
  const r = await migrateHome({
    ...opts, home: opts.home ?? h, env: {}, cfg: opts.cfg ?? {}, deps,
    out: (l) => out.push(l), err: (l) => err.push(l), sleep: async () => {}, fs: opts.fs,
    retries: opts.retries ?? 1, retryMs: 0,
    fetchHealth: opts.fetchHealth ?? (() => { throw new Error("fetch called"); }),
    wslRun: opts.wslRun ?? (() => { throw new Error("wsl called"); }),
  });
  return { ...r, out, err, calls };
}
