// Run identity (provider/runner stamping), the cooperative stop valve and its
// signal handlers, and the memory floor the spawn path is gated on.
import { appendRunLog } from "../results.mjs";
import { readLeafRecords } from "../leaf-records.mjs";
import { reapAndLog, fallbackWarning } from "../reap.mjs";

export function createRunIdentity(ctx) {
  const { cfg, providerRegistry, plan } = ctx;
  const providerCache = cfg.modelCache || cfg.models || [];
  const resolvedIdentity = (task) => providerRegistry.resolve(task, { cache: providerCache, config: cfg });
  // Hand-built unit plans predate durable provider identity. Keep their old
  // compact log shape, while every normalized manifest task (which has an
  // explicit provider) carries the provider and derived runner everywhere.
  const durableIdentity = (task) => {
    if (task?.provider === undefined) return {};
    const identity = resolvedIdentity(task);
    return { provider: identity.provider, runner: providerRegistry.get(identity.provider).runnerId };
  };

  // Cooperative stop: a control file, not a pid-kill — Windows TerminateProcess
  // runs no handler, so an external kill can never route through this, and a
  // pid the OS has since reused must never be mistaken for this run's engine.
  // Idempotent: the first caller (stop file or a signal) wins. Registered before
  // any await below so a signal during the health/quota preflight is caught too.
  const requestStop = (reason) => {
    if (ctx.stopRequested) return;
    ctx.stopRequested = true;
    ctx.stopReason = reason;
    appendRunLog(plan.resultsDir, { ts: new Date().toISOString(), event: "run-stop", reason });
    reapLeaves([...ctx.children.keys()]);
    ctx.wake();
  };
  // Reap the named live leaves (or, with no ids, every leaf the run ever recorded): a bare
  // child.kill() ends one process and leaves its tree. A fallback is said out loud, since
  // the descendants it could not reach are the operator's to find. A run-end sweep that
  // succeeded is logged per leaf, so a later epoch does not sweep the same leaf again.
  const heartbeatMs = Math.max(50, (cfg.heartbeatSecs ?? 15) * 1000);
  const reapLeaves = (ids, { killFirst = false } = {}) => {
    const open = ids ?? null;
    const records = readLeafRecords(plan.resultsDir, { heartbeatMs }).records.filter((r) => open === null || (open.includes(r.id) && r.settledMs === undefined));
    const children = new Map((open ?? []).filter((id) => ctx.children.has(id)).map((id) => [id, ctx.children.get(id)]));
    const now = ctx.io.now();
    const result = reapAndLog(ctx.io, plan.resultsDir, records, { children, killFirst, engineAlive: true, lastBeatMs: now, heartbeatMs });
    if (result.failure) ctx.io.stdout(fallbackWarning(result.failure.ids, result.failure.reason));
    else if (open === null) {
      for (const r of records.filter((x) => !x.reaped)) appendRunLog(plan.resultsDir, { ts: new Date(now).toISOString(), event: "leaf-settle", id: r.id, settledMs: now, reaped: true });
    }
    return result;
  };
  const onSignal = (sig) => () => requestStop(`signal:${sig}`);
  const sigintHandler = onSignal("SIGINT");
  const sigtermHandler = onSignal("SIGTERM");
  process.once("SIGINT", sigintHandler);
  process.once("SIGTERM", sigtermHandler);
  // A closed terminal: the detached POSIX leaves would otherwise outlive the engine.
  const sighupHandler = onSignal("SIGHUP");
  process.once("SIGHUP", sighupHandler);
  const offSignals = () => {
    process.off("SIGINT", sigintHandler);
    process.off("SIGTERM", sigtermHandler);
    process.off("SIGHUP", sighupHandler);
  };

  const memLow = (mb) => mb > 0 && ctx.io.freeMemMb() < mb;
  return { resolvedIdentity, durableIdentity, requestStop, reapLeaves, offSignals, sigintHandler, sigtermHandler, memLow };
}
