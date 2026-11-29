// Lineage sampling (Windows): on each heartbeat, record what hangs off every live leaf, so a
// reap can later prove an orphan was the leaf's. The listing is read asynchronously and never
// awaited by the heartbeat; a listing still in flight skips the next beat rather than queueing.
import { appendRunLog } from "../runlog-append.mjs";
import { liveDescendants } from "../process-listing.mjs";

export function createTreeSampler(ctx) {
  const seen = new Map(); // leaf id -> Set of "pid@createdMs" already recorded
  let inFlight = false;

  const record = ({ procs }) => {
    for (const [id, child] of [...ctx.children]) {
      if (!child.pid) continue;
      const known = seen.get(id) ?? seen.set(id, new Set()).get(id);
      const fresh = liveDescendants(procs, child.pid).filter((p) => !known.has(`${p.pid}@${p.createdMs}`));
      if (!fresh.length) continue;
      appendRunLog(ctx.plan.resultsDir, { ts: new Date().toISOString(), event: "leaf-tree", id, atMs: ctx.io.now(), procs: fresh });
      for (const p of fresh) known.add(`${p.pid}@${p.createdMs}`);
    }
  };

  return () => {
    if (!ctx.io.listProcesses || inFlight) return;
    const live = [...ctx.children.values()].some((c) => c.pid && c.exitCode === null && c.signalCode === null);
    if (!live) return;
    inFlight = true;
    new Promise((resolve) => resolve(ctx.io.listProcesses()))
      .then((listing) => { if (listing?.procs) record(listing); })
      .catch(() => { /* a missed sample only narrows what a reap can prove */ })
      .finally(() => { inFlight = false; });
  };
}
