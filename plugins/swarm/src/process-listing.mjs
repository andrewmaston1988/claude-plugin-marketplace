// One Windows process listing, sync for a reap and async for the heartbeat's lineage sample.
// Win32_Process keeps a dead parent's pid in ParentProcessId, which is why an orphan still names its shell.
import { spawnSync as nodeSpawnSync, execFile as nodeExecFile } from "node:child_process";

export const SHELLS = ["powershell", "pwsh"];
export const LISTING_TIMEOUT_MS = 10_000;
const LISTING_SCRIPT = "Get-CimInstance Win32_Process | ForEach-Object { if ($_.CreationDate) { '{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } }";
const shellArgs = ["-NoProfile", "-NonInteractive", "-Command", LISTING_SCRIPT];
const MAX_BUFFER = 64 * 1024 * 1024;

// pid -> { pid, ppid, created }, created in epoch ms.
export function parseListing(text) {
  const procs = new Map();
  for (const line of String(text ?? "").split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s*$/.exec(line);
    if (m) procs.set(Number(m[1]), { pid: Number(m[1]), ppid: Number(m[2]), created: Number(m[3]) });
  }
  return procs;
}

export function listProcesses(spawnSync = nodeSpawnSync) {
  let lastError = "no PowerShell found";
  for (const shell of SHELLS) {
    let r;
    try {
      r = spawnSync(shell, shellArgs, { encoding: "utf8", windowsHide: true, timeout: LISTING_TIMEOUT_MS, maxBuffer: MAX_BUFFER });
    } catch (e) { lastError = `${shell}: ${e.message}`; continue; }
    if (r?.error) { lastError = `${shell}: ${r.error.code ?? r.error.message}`; continue; }
    if (r?.status !== 0) { lastError = `${shell} exited ${r?.status}`; continue; }
    return { procs: parseListing(r.stdout) };
  }
  return { error: lastError };
}

// Never blocks the caller: resolves { procs } or { error }, and never rejects.
export async function listProcessesAsync(execFile = nodeExecFile) {
  let lastError = "no PowerShell found";
  for (const shell of SHELLS) {
    const r = await new Promise((resolve) => {
      try {
        execFile(shell, shellArgs, { encoding: "utf8", windowsHide: true, timeout: LISTING_TIMEOUT_MS, maxBuffer: MAX_BUFFER },
          (error, stdout) => resolve({ error, stdout }));
      } catch (error) { resolve({ error }); }
    });
    if (r.error) { lastError = `${shell}: ${r.error.code ?? r.error.message}`; continue; }
    return { procs: parseListing(r.stdout) };
  }
  return { error: lastError };
}

// The live descendants of `rootPid`: every process reached through an unbroken chain of
// parents that were alive when the child was born (a parent younger than its child is a
// recycled pid, not the parent). Returns [{ pid, createdMs }].
export function liveDescendants(procs, rootPid) {
  const root = procs.get(rootPid);
  if (!root) return [];
  const found = new Map([[rootPid, root]]);
  for (let grew = true; grew;) {
    grew = false;
    for (const p of procs.values()) {
      if (found.has(p.pid)) continue;
      const parent = found.get(p.ppid);
      if (parent && parent.created <= p.created) { found.set(p.pid, p); grew = true; }
    }
  }
  found.delete(rootPid);
  return [...found.values()].map((p) => ({ pid: p.pid, createdMs: p.created }));
}
