// `swarm status <resultsDir> [--watch]` and `swarm status --mine` — split out of swarm.mjs,
// which now just dispatches to it, the same shape as cmd-grade.mjs. One command's two modes:
// a progress view of one run, and the session-scoped list of runs still holding worktrees.
import { getConfig, swarmHome } from "../src/config.mjs";
import { costOfFor } from "../src/run-cost.mjs";
import { renderStatus } from "../src/results.mjs";
import { launcherSession } from "../src/scheduler.mjs";
import { dim, out, err } from "../src/ui.mjs";
import { refreshForReader } from "../src/wsl/client.mjs";

// This session's finished runs whose kept worktrees are still on disk, each with the
// command that prunes it. Read-only — it prunes nothing — and it lists every run this
// session owns while its trees remain, including the ones the nudge hook has already
// named: the marker gates the hook's line, never this listing.
async function mine() {
  const sessionId = launcherSession(process.env);
  if (!sessionId) {
    err("swarm: status --mine needs a session — set CODEX_SESSION_ID or CLAUDE_CODE_SESSION_ID, or name one run dir: swarm status <resultsDir>.");
    return 1;
  }
  const { projectRunsHoldingWorktrees, formatMineStatus } = await import("../src/prune-nudge.mjs");
  const { realRepoToplevel } = await import("../src/manifest-leaf-guard.mjs");
  const { unstartedRunSkeleton } = await import("../src/engine-lock.mjs");
  // A missing toplevel is not an all-clear: runs are filed per repo, so the scan below
  // would find nothing and print the empty case from anywhere outside a checkout.
  const cwd = process.cwd();
  const toplevel = realRepoToplevel(cwd);
  if (!toplevel) {
    err(`swarm: status --mine needs a git repo — ${cwd} is not inside one.`);
    return 1;
  }
  // One config read for the scan's treeRoot, its configured lease, and the skeleton
  // verdict — the same inputs the prune CLI and the nudge hook pass.
  const cfg = getConfig();
  const heartbeatMs = Math.max(50, (cfg.heartbeatSecs ?? 15) * 1000);
  const runs = projectRunsHoldingWorktrees({
    home: swarmHome(process.env), toplevel, sessionId, cfg, heartbeatMs, isSkeleton: unstartedRunSkeleton,
  });
  for (const line of formatMineStatus(runs)) out(line);
  return 0;
}

export async function cmdStatus(rest) {
  // Parsed before the positional dir: `--mine` is a flag, and rest[0] is a path.
  await refreshForReader(rest.includes("--mine") ? null : rest[0], err);
  if (rest.includes("--mine")) return await mine();
  const quietWarnMs = (getConfig().quietWarnSecs ?? 60) * 1000;
  // The heartbeat bound a stale claim is judged against, the same one every reader of run
  // liveness uses from config.
  const heartbeatMs = Math.max(50, (getConfig().heartbeatSecs ?? 15) * 1000);
  if (rest.includes("--watch")) {
    const ivIdx = rest.indexOf("--interval");
    const secs = ivIdx >= 0 ? Math.max(1, Number(rest[ivIdx + 1]) || 5) : 5;
    // Repaint until Ctrl-C. Env override lets tests bound the loop.
    const maxTicks = Number(process.env.SWARM_WATCH_TICKS) || Infinity;
    for (let i = 0; i < maxTicks; i++) {
      if (i > 0) await refreshForReader(rest[0], err);
      process.stdout.write("\x1b[2J\x1b[H");
      out(renderStatus(rest[0], Date.now(), quietWarnMs, costOfFor(getConfig()), heartbeatMs));
      out(dim(`(watch: refreshing every ${secs}s — Ctrl-C to exit)`));
      await new Promise((r) => setTimeout(r, secs * 1000));
    }
    return 0;
  }
  out(renderStatus(rest[0], Date.now(), quietWarnMs, costOfFor(getConfig()), heartbeatMs));
  return 0;
}
