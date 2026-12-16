// The closing line of a prune report sums only the bytes it actually measured. A removed
// row whose size the distro could not answer carries `bytes: null`, never 0, so summing
// those to "0.00 GB" claims the prune freed nothing — a number nobody measured.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { ok } from "node:assert/strict";
import { formatPrune } from "../src/prune.mjs";

test("formatPrune: an all-unmeasured total is unavailable, and a partial total says it is measured bytes", () => {
  const unknown = formatPrune([
    { path: "/r/wt-a", branch: "swarm/a", bytes: null },
    { path: "/r/wt-b", branch: "swarm/b", bytes: null },
  ]);
  ok(!/freed 0\.00 GB/.test(unknown), `an all-unmeasured total must not read as a measured zero: ${unknown}`);
  ok(/freed size unavailable across 2 worktrees \(2 unmeasured\)/.test(unknown), unknown);

  const dry = formatPrune([{ path: null, branch: "swarm/b", bytes: null }], { dryRun: true });
  ok(/would free size unavailable across 0 worktrees and 1 branch \(1 unmeasured\)/.test(dry), dry);

  const partial = formatPrune([
    { path: "/r/wt-a", branch: "swarm/a", bytes: 1073741824 },
    { path: "/r/wt-b", branch: "swarm/b", bytes: null },
  ]);
  ok(/freed 1\.00 GB measured across 2 worktrees \(1 unmeasured\)/.test(partial), partial);
});
