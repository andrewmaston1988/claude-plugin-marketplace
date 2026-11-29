// A fake Windows process table for reapLeaves. Rows are [pid, ppid, createdMs]; the listing
// text is what the PowerShell call prints, and taskkill calls are recorded in order.
// `envs` fakes the environment reader: pid -> { leaf, corr } for a readable process; a pid
// left out is unreadable. The reader is the one spawn that carries SWARM_REAP_PIDS.
export function winHarness(rows, { listing, envs = {}, envFails = false } = {}) {
  const calls = [];
  const envCalls = []; // the pids each environment read was asked about
  const killed = [];
  const spawnSync = (cmd, args, opts) => {
    if (opts?.env?.SWARM_REAP_PIDS !== undefined) {
      const pids = opts.env.SWARM_REAP_PIDS.split(",").filter(Boolean).map(Number);
      envCalls.push(pids);
      if (envFails) return { status: null, error: Object.assign(new Error("boom"), { code: "ETIMEDOUT" }) };
      return { status: 0, stdout: pids.map((p) => (envs[p] ? `${p}\t${envs[p].leaf ?? "-"}\t${envs[p].corr ?? "-"}` : `${p}\tERR`)).join("\r\n") };
    }
    calls.push({ cmd, args });
    if (cmd === "taskkill") {
      killed.push(Number(args[args.indexOf("/PID") + 1]));
      return { status: 0 };
    }
    if (listing) return listing(cmd, args);
    return { status: 0, stdout: rows.map((r) => r.join(" ")).join("\n") };
  };
  const listings = () => calls.filter((c) => c.cmd !== "taskkill");
  return { spawnSync, calls, envCalls, killed, listings };
}
export const winOpts = (h, extra = {}) => ({ platform: "win32", spawnSync: h.spawnSync, now: 100_000, protect: [], ...extra });
