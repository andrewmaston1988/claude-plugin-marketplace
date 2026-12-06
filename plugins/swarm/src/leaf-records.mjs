import { readFileSync } from "node:fs";
import { join } from "node:path";

const LEAF_LINE = /"event":"(?:leaf-|reap-failed|run-start)/;
const TS = /"ts":"([^"]+)"/;
const validProc = (p) => Number.isInteger(p?.pid) && Number.isFinite(p?.createdMs);

// Every leaf spawned in this run dir across every epoch; a reaped settle marks every record
// of its id. `endMs` is a lower bound on an earlier epoch's last beat: the log holds no heartbeats.
export function readLeafRecords(dir, { heartbeatMs = 15_000 } = {}) {
  const records = [];
  const reapFailed = [];
  let text;
  try { text = readFileSync(join(dir, "run.log"), "utf8"); } catch { return { records, reapFailed }; }
  let epochFrom = 0; // records[epochFrom..] belong to the current epoch
  let lastLine = "";
  const closeEpoch = (nextStartMs, epochLastLine) => {
    const lastTs = Date.parse(TS.exec(epochLastLine)?.[1]);
    for (const r of records.slice(epochFrom)) {
      if (r.settledMs !== undefined) continue;
      const bounds = [nextStartMs, lastTs + 2 * heartbeatMs].filter(Number.isFinite);
      if (bounds.length) r.endMs = Math.max(r.startedMs, Math.min(...bounds));
    }
    epochFrom = records.length;
  };
  for (const line of text.split("\n")) {
    if (!line) continue;
    const previous = lastLine;
    lastLine = line;
    if (line.includes('"event":"leaf-tree"')) {
      let e;
      try { e = JSON.parse(line); } catch { continue; }
      const record = records.findLast((r) => r.id === e.id);
      if (record) record.tree = [...(record.tree ?? []), ...(e.procs ?? []).filter(validProc).map((p) => ({ pid: p.pid, createdMs: p.createdMs }))];
      continue;
    }
    if (!LEAF_LINE.test(line)) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; } // torn tail write mid-run
    if (e?.event === "run-start") {
      closeEpoch(Date.parse(e.ts), previous);
    } else if (e?.event === "leaf-spawn" && Number.isInteger(e.pid) && Number.isFinite(e.startedMs)) {
      records.push({ id: e.id, pid: e.pid, startedMs: e.startedMs, ...(typeof e.corr === "string" && e.corr && { corr: e.corr }), ...(typeof e.host === "string" && e.host && { host: e.host }) });
    } else if (e?.event === "leaf-settle") {
      const open = records.findLast((r) => r.id === e.id && r.settledMs === undefined);
      if (open) open.settledMs = e.settledMs;
      if (e.reaped) for (const r of records) if (r.id === e.id) r.reaped = true;
    } else if (e?.event === "reap-failed") {
      for (const id of e.ids ?? []) if (!reapFailed.includes(id)) reapFailed.push(id);
    }
  }
  return { records, reapFailed };
}
