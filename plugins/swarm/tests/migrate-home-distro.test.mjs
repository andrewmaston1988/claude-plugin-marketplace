import "./helpers/isolate-home.mjs";
// The distro half of `swarm migrate-home`: two homes, two locks, the requester's lease and `/health`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { home, read, run, w } from "./helpers/migrate-fixture.mjs";

const eq = assert.equal, ok = assert.ok, de = assert.deepEqual;

function distroDeps(h, over = {}) {
  const d = { claims: [], releases: [], live: [], rekeys: [], probes: [], req: join(h, "requester") };
  d.deps = {
    winToWsl: () => d.req,
    wslToWin: (p) => (p.startsWith(join(h, "mounted")) ? "C:\\Users\\x\\.swarm" : null),
    migrationLockLive: (h2, opts) => { d.live.push({ home: h2, opts }); return over.live ?? true; },
    claimMigrationLock: (h2, opts) => { d.claims.push({ home: h2, opts }); return { ok: true, claim: { path: join(h2, ".migrate.lock") } }; },
    releaseMigrationLock: (claim) => d.releases.push(claim.path),
    rekeyServiceRuns: (o) => d.rekeys.push(o), serviceRunsRoot: () => join(h, "service"),
    readToken: () => "requester-token", heldTrees: () => over.held ?? [],
    engineLive: over.engineLive ?? (() => false), ...over,
  };
  return d;
}

test("distro: refuses without the parent's live lease and renames nothing", async () => {
  const h = home(); const own = join(h, "distro"); w(join(own, "runs", "R", "X", "results", "a.json"), "a");
  const d = distroDeps(h, { live: false });
  const r = await run(h, { distro: true, home: own, requesterHome: "C:\\Users\\x\\.swarm", cfg: {}, deps: d.deps });
  eq(r.code, 1); ok(r.err.join("\n").includes("live migrate lease"), r.err.join("\n")); ok(existsSync(join(own, "runs", "R", "X", "results", "a.json")));
});

test("distro: claims the distro-local lock and re-keys then moves the local stores when idle", async () => {
  const h = home(); const own = join(h, "distro");
  w(join(own, "runs", "R", "X", "results", "a.json"), "a"); w(join(own, "worktrees", "R", "X", "leaf", ".keep"), "");
  const d = distroDeps(h);
  const r = await run(h, { distro: true, home: own, distroHome: own, requesterHome: "C:\\Users\\x\\.swarm", cfg: {}, deps: d.deps, fetchHealth: async (o) => { d.probes.push(o); return { live: 0 }; } });
  eq(r.code, 0, r.err.join("\n")); de(d.claims.map((c) => c.home), [own], "only the distro-local lock is claimed in driven mode");
  de(d.releases, [join(own, ".migrate.lock")]);
  de(d.rekeys, [{ root: join(h, "service"), oldRuns: join(d.req, "runs"), newRuns: join(d.req, "output") }]);
  eq(read(join(own, "output", "R", "X", "results", "a.json")), "a"); ok(existsSync(join(own, ".worktrees", "R", "X", "leaf")));
  ok(!existsSync(join(own, "runs")) && !existsSync(join(own, "worktrees")));
});

test("distro: a busy service refuses before the re-key and the moves", async () => {
  const h = home(); const own = join(h, "distro"); w(join(own, "runs", "R", "X", "results", "a.json"), "a");
  const d = distroDeps(h);
  const r = await run(h, { distro: true, home: own, distroHome: own, requesterHome: "C:\\x", cfg: {}, deps: d.deps, fetchHealth: async () => ({ live: 1 }) });
  eq(r.code, 1); eq(d.rekeys.length, 0); ok(existsSync(join(own, "runs", "R", "X", "results", "a.json"))); de(d.releases, [join(own, ".migrate.lock")]);
});

test("distro: the requester's wsl.port and heartbeatSecs drive the probe and the lease", async () => {
  const h = home(); const own = join(h, "distro"); const d = distroDeps(h);
  w(join(d.req, "config.json"), JSON.stringify({ heartbeatSecs: 60, wsl: { port: 7444 } }));
  const r = await run(h, { distro: true, home: own, distroHome: own, requesterHome: "C:\\x", cfg: {}, deps: d.deps, fetchHealth: async (o) => { d.probes.push(o); return { live: 0 }; } });
  eq(r.code, 0, r.err.join("\n")); eq(d.live[0].opts.heartbeatMs, 60_000); eq(d.claims[0].opts.heartbeatMs, 60_000);
  de(d.probes[0], { port: 7444, token: "requester-token" });
});

test("distro: a missing requester wsl block uses the 7332/15s defaults", async () => {
  const h = home(); const own = join(h, "distro"); const d = distroDeps(h);
  const r = await run(h, { distro: true, home: own, distroHome: own, requesterHome: "C:\\x", cfg: {}, deps: d.deps, fetchHealth: async (o) => { d.probes.push(o); return { live: 0 }; } });
  eq(r.code, 0, r.err.join("\n")); eq(d.live[0].opts.heartbeatMs, 15_000); eq(d.probes[0].port, 7332);
});

test("distro: standalone --distro claims the mounted requester home then the distro-local lock, releasing local first", async () => {
  const h = home(); const mounted = join(h, "mounted-home"), local = join(h, "local-home"); w(join(local, "runs", "R", "X", "results", "a.json"), "a");
  const d = distroDeps(h); const order = [];
  d.deps.claimMigrationLock = (home2) => { order.push(["claim", home2]); return { ok: true, claim: { path: join(home2, ".migrate.lock") } }; };
  d.deps.startLeaseRefresher = (claim) => ({ stop() { order.push(["stop", claim.path]); }, lost: () => false });
  d.deps.releaseMigrationLock = (claim) => order.push(["release", claim.path]);
  const r = await run(h, { distro: true, home: mounted, distroHome: local, cfg: {}, deps: d.deps, fetchHealth: async () => ({ live: 0 }) });
  eq(r.code, 0, r.err.join("\n")); de(order.filter((e) => e[0] === "claim"), [["claim", mounted], ["claim", local]]);
  de(order.filter((e) => e[0] === "release").map((e) => e[1]), [join(local, ".migrate.lock"), join(mounted, ".migrate.lock")]);
  eq(read(join(local, "output", "R", "X", "results", "a.json")), "a");
});

test("distro: standalone --distro with a distro-local SWARM_HOME is refused", async () => {
  const h = home(); const own = join(h, "local-home"); w(join(own, "runs", "R", "X", "results", "a.json"), "a"); const d = distroDeps(h);
  const r = await run(h, { distro: true, home: own, distroHome: own, cfg: {}, deps: d.deps });
  eq(r.code, 1); ok(r.err.join("\n").includes("run swarm migrate-home on Windows"), r.err.join("\n")); eq(d.claims.length, 0);
  ok(existsSync(join(own, "runs", "R", "X", "results", "a.json")));
});

test("distro: a live distro-native engine refuses and nothing moves", async () => {
  const h = home(); const own = join(h, "distro"), dir = join(own, "runs", "R", "X"); w(join(dir, "results", "a.json"), "a");
  const d = distroDeps(h, { engineLive: (p) => p === dir });
  const r = await run(h, { distro: true, home: own, distroHome: own, requesterHome: "C:\\x", cfg: {}, deps: d.deps, fetchHealth: async () => ({ live: 0 }) });
  eq(r.code, 1); ok(r.err.join("\n").includes("swarm stop"), r.err.join("\n")); ok(existsSync(join(dir, "results", "a.json"))); eq(d.rekeys.length, 0);
});

test("distro: a lost distro-local lease after the re-key renames no root", async () => {
  const h = home(); const own = join(h, "distro"); w(join(own, "runs", "R", "X", "results", "a.json"), "a");
  const d = distroDeps(h); let calls = 0;
  d.deps.startLeaseRefresher = () => ({ stop() {}, lost: () => ++calls > 2 });
  const r = await run(h, { distro: true, home: own, distroHome: own, requesterHome: "C:\\x", cfg: {}, deps: d.deps, fetchHealth: async () => ({ live: 0 }) });
  eq(r.code, 1); ok(existsSync(join(own, "runs", "R", "X", "results", "a.json")), "the runs move did not happen after the loss"); de(d.releases, [join(own, ".migrate.lock")]);
});

test("distro: the parent lease stopping between the moves aborts before the run root moves", async () => {
  const h = home(); const own = join(h, "distro");
  w(join(own, "runs", "R", "X", "results", "a.json"), "a"); w(join(own, "worktrees", "R", "X", "leaf", ".keep"), "");
  const d = distroDeps(h); let lives = 0;
  d.deps.migrationLockLive = () => ++lives < 3;
  const r = await run(h, { distro: true, home: own, distroHome: own, requesterHome: "C:\\x", cfg: {}, deps: d.deps, fetchHealth: async () => ({ live: 0 }) });
  eq(r.code, 1); ok(existsSync(join(own, "runs", "R", "X", "results", "a.json")), "the runs root did not move");
  de(d.releases, [join(own, ".migrate.lock")]);
});
