// Where the service finds a run across the layout cutover, and the distro-local legacy tree root
// every forwarded request carries. Both are service-side lookups that the exec request handler and
// its callers share; keeping them here holds exec.mjs to its request-handling seam.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, posix } from "node:path";
import { swarmHome } from "../config.mjs";
import * as resultsModule from "../results.mjs";
import { readWslRecord } from "../wsl-record.mjs";
import * as runDirs from "./run-dirs.mjs";

// The distro-local legacy tree root. The service's SWARM_HOME is the mounted Windows home while a
// configured treeRoot expands inside the distro, so the distro's own <home>/.swarm/worktrees names a
// root neither input covers. One JSON array of absolute paths — the SWARM_LANDED_BASES encoding —
// is carried on every forwarded request, because a forwarded run or ask resolves and authorises a
// tree as well as prune does. JSON.stringify escapes a home containing a quote or a backslash.
export function distroLegacyTreeRoots(home = homedir()) {
  return JSON.stringify([posix.join(home, ".swarm/worktrees")]);
}

// The service dir that actually holds a requester's run, paired with that run's own
// requester spelling. During the cutover the store stays keyed from the pre-move base
// while the requester's spelling moves to output/, so the spelling's key can miss; the
// recognised anchor's other spelling is tried before the minted path. One resolver gives
// both the lookup dir and the recorded spelling, so a resumed legacy run re-publishes it.
export function locateServiceRun(root, requesterDir, {
  home = swarmHome(),
  resolveServiceRun = runDirs.resolveServiceRun,
  swapAnchor = resultsModule.swapAnchor,
} = {}) {
  const own = runDirs.serviceRunDir(requesterDir, root);
  const ownRecord = existsSync(own) ? readWslRecord(own) : null;
  let serviceDir = own;
  let record = ownRecord;
  // A side that holds a run record is the live side; an existing but recordless spelling wins only
  // when the other spelling holds no record either, so a crashed empty dir cannot mask the run.
  if (!ownRecord && typeof swapAnchor === "function") {
    const other = swapAnchor(requesterDir, { home });
    if (other && other !== requesterDir) {
      const candidate = runDirs.serviceRunDir(other, root);
      const candidateRecord = existsSync(candidate) ? readWslRecord(candidate) : null;
      if (candidateRecord || (!existsSync(own) && existsSync(candidate))) {
        serviceDir = candidate;
        record = candidateRecord;
      }
    }
  }
  // The dir is spelt for this host — the service's own filesystem, which is Windows when the
  // service runs there — so its last two segments are read with the host's separator rules.
  const name = basename(serviceDir);
  const key = basename(dirname(serviceDir));
  // A record is what pairs a run with its own spelling; without one (or when an older record
  // predates the field) there is nothing to pair, and the handed spelling names the minted path
  // as before (a wait may legitimately have no record).
  if (record && typeof resolveServiceRun === "function") {
    return resolveServiceRun(root, { key, name, record, requesterDir });
  }
  return { id: `${key}/${name}`, serviceDir, requesterDir: record?.requester ?? requesterDir };
}
