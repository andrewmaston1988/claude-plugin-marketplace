// One Windows process listing, sync for a reap and async for the heartbeat's lineage sample.
// Win32_Process keeps a dead parent's pid in ParentProcessId, which is why an orphan still names its shell.
import { spawnSync as nodeSpawnSync, execFile as nodeExecFile } from "node:child_process";
import { tmpdir } from "node:os";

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
      // A directory of the listing's own, never the caller's. The process outlives the
      // caller — the engine exits on a stop with a sample still in flight — and on Windows
      // a live process whose cwd is a directory keeps that directory undeletable until it
      // ends, so an inherited cwd pins the caller's run dir or worktree for up to the
      // listing timeout.
      try {
        execFile(shell, shellArgs, { encoding: "utf8", windowsHide: true, timeout: LISTING_TIMEOUT_MS, maxBuffer: MAX_BUFFER, cwd: tmpdir() },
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

// The environment reader. A process's environment sits in its PEB: NtQueryInformationProcess
// gives the PEB address, whose ProcessParameters hold the environment block (x64 offsets:
// PEB+0x20 -> parameters, +0x80 environment, +0x3F0 its size). Only the two marker variables
// leave PowerShell, so nothing else in a leaf's environment is ever printed. Same-user
// processes only: a process that cannot be opened or read prints ERR.
const ENV_READER = `
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class SwarmEnvReader {
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool ReadProcessMemory(IntPtr h, IntPtr addr, byte[] buf, IntPtr size, out IntPtr read);
  [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr h, int cls, ref PBI info, int len, out int ret);
  [StructLayout(LayoutKind.Sequential)] struct PBI { public IntPtr Exit; public IntPtr Peb; public IntPtr Aff; public IntPtr Prio; public IntPtr Pid; public IntPtr Ppid; }
  static byte[] Read(IntPtr h, long addr, int n) {
    var b = new byte[n]; IntPtr got;
    if (!ReadProcessMemory(h, new IntPtr(addr), b, new IntPtr(n), out got) || got.ToInt64() != n) return null;
    return b;
  }
  public static string Env(int pid) {
    IntPtr h = OpenProcess(0x0410, false, pid);
    if (h == IntPtr.Zero) return null;
    try {
      var pbi = new PBI(); int ret;
      if (NtQueryInformationProcess(h, 0, ref pbi, Marshal.SizeOf(pbi), out ret) != 0 || pbi.Peb == IntPtr.Zero) return null;
      var pp = Read(h, pbi.Peb.ToInt64() + 0x20, 8); if (pp == null) return null;
      long parms = BitConverter.ToInt64(pp, 0);
      var ep = Read(h, parms + 0x80, 8); var es = Read(h, parms + 0x3F0, 8);
      if (ep == null || es == null) return null;
      long envAddr = BitConverter.ToInt64(ep, 0); long size = BitConverter.ToInt64(es, 0);
      if (envAddr == 0 || size <= 0 || size > 32L * 1024 * 1024) return null;
      var env = Read(h, envAddr, (int)size); if (env == null) return null;
      return Encoding.Unicode.GetString(env);
    } finally { CloseHandle(h); }
  }
}
'@
foreach ($p in ($env:SWARM_REAP_PIDS -split ',')) {
  if (-not $p) { continue }
  $e = [SwarmEnvReader]::Env([int]$p)
  if ($null -eq $e) { "$p\`tERR"; continue }
  $leaf = '-'; $corr = '-'
  foreach ($kv in ($e -split "\`0")) {
    if ($kv.StartsWith('SWARM_LEAF=')) { $leaf = $kv.Substring(11) }
    elseif ($kv.StartsWith('CORRELATION_ID=')) { $corr = $kv.Substring(15) }
  }
  "$p\`t$leaf\`t$corr"
}
`;
const ENV_ARGS = ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(ENV_READER, "utf16le").toString("base64")];

// pid -> { leaf, corr } (each "-" when absent), or null for a process whose environment could not be read.
export function parseEnvReads(text) {
  const envs = new Map();
  for (const line of String(text ?? "").split("\n")) {
    const m = /^(\d+)\t(?:ERR|([^\t\r]*)\t([^\r]*))\r?$/.exec(line);
    if (m) envs.set(Number(m[1]), m[2] === undefined ? null : { leaf: m[2], corr: m[3] });
  }
  return envs;
}

// Reads only the pids asked about. The pids travel in the environment, not the command line,
// so the length of the list cannot overflow it. Returns { envs } or { error }.
export function readLeafEnvs(pids, spawnSync = nodeSpawnSync) {
  let lastError = "no PowerShell found";
  for (const shell of SHELLS) {
    let r;
    try {
      r = spawnSync(shell, ENV_ARGS, { encoding: "utf8", windowsHide: true, timeout: LISTING_TIMEOUT_MS, maxBuffer: MAX_BUFFER, env: { ...process.env, SWARM_REAP_PIDS: pids.join(",") } });
    } catch (e) { lastError = `${shell}: ${e.message}`; continue; }
    if (r?.error) { lastError = `${shell}: ${r.error.code ?? r.error.message}`; continue; }
    if (r?.status !== 0) { lastError = `${shell} exited ${r?.status}`; continue; }
    return { envs: parseEnvReads(r.stdout) };
  }
  return { error: lastError };
}
