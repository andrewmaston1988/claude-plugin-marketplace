import { readFileSync } from "node:fs";
import { join } from "node:path";

// Every leaf the engine ever spawned in this run dir, across every epoch of a resume
// (run-start does not clear them: an earlier engine's orphans are still the run's to reap).
// A leaf-settle closes the latest open spawn of its id. `reapFailed` is the ids any
// reap fell back on, so a stop can say whose descendants may remain.
export function readLeafRecords(dir) {
  const records = [];
  const reapFailed = [];
  let text;
  try { text = readFileSync(join(dir, "run.log"), "utf8"); } catch { return { records, reapFailed }; }
  for (const line of text.split("\n")) {
    if (!line.includes('"event":"leaf-') && !line.includes('"event":"reap-failed"')) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; } // torn tail write mid-run
    if (e?.event === "leaf-spawn" && Number.isInteger(e.pid) && Number.isFinite(e.startedMs)) {
      records.push({ id: e.id, pid: e.pid, startedMs: e.startedMs });
    } else if (e?.event === "leaf-settle") {
      const open = records.findLast((r) => r.id === e.id && r.settledMs === undefined);
      if (open) open.settledMs = e.settledMs;
    } else if (e?.event === "reap-failed") {
      for (const id of e.ids ?? []) if (!reapFailed.includes(id)) reapFailed.push(id);
    }
  }
  return { records, reapFailed };
}
