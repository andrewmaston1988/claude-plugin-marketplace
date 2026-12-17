// The WSL run record's writers: a run's host, requester spelling and branch transfers, written when
// the run starts and again when it settles. Kept beside the service-run lookup so exec.mjs holds the
// request-handling seam rather than the record's fields.
import { basename } from "node:path";
import { runScopeKey } from "../worktree.mjs";
import { readWslRecord, writeWslRecord } from "../wsl-record.mjs";
import { hostId } from "./paths.mjs";
import { cloneIdentity } from "./repos.mjs";
import { isInPlace } from "./request-repos.mjs";

// The branch locations a settled run's work lives at, for the requester to fetch.
export function emitTransfers({ emit, rec, resultsDir, cfg, git, inPlace }) {
  const runPrefix = `${cfg.worktreeBranchPrefix || "swarm/"}${runScopeKey(resultsDir)}/`;
  const pathMap = Array.isArray(rec.pathMap) ? rec.pathMap : [];
  const clones = new Map(pathMap.filter((entry) => !isInPlace(entry)).map((entry) => [entry.physical, entry]));
  for (const { physical, logical } of clones.values()) {
    const requester = cloneIdentity(physical, git) ?? logical;
    emit({ git: { name: basename(physical), logical: requester, prefix: runPrefix } });
  }
}

// A run or ask records its final host and requester spelling, then announces its transfers. A wait
// must stay read-only: a concurrent run can retire and republish the record while it polls.
export function recordAndEmitTransfers({ emit, rec, resultsDir, requesterDir, paths, cfg, git, inPlace }) {
  rec.host = hostId();
  rec.requester = requesterDir ?? paths.outboundPath(resultsDir);
  writeWslRecord(resultsDir, rec);
  emitTransfers({ emit, rec, resultsDir, cfg, git, inPlace });
}

// Records a run's path map and snapshots as soon as the engine names its results directory, so a service
// killed mid-run leaves its snapshots on record. Returns `{ previous }`, the record it replaced (null when there
// was none), or null when nothing was written.
export function recordRunStart(resultsDir, entries, paths, say, requesterDir) {
  if (!resultsDir) return null;
  try {
    const previous = readWslRecord(resultsDir);
    const older = (previous?.pathMap ?? []).filter((entry) => entry.snapshot && !entries.some((e) => e.snapshot === entry.snapshot));
    writeWslRecord(resultsDir, { ...previous, host: hostId(), requester: requesterDir ?? paths.outboundPath(resultsDir), pathMap: [...entries, ...older] });
    return { previous };
  } catch (e) {
    say("err", `swarm: could not record the run in ${resultsDir}: ${e.message}`);
    return null;
  }
}
