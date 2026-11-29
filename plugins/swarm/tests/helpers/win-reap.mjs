// A fake Windows process table for reapLeaves. Rows are [pid, ppid, createdMs]; the listing
// text is what the PowerShell call prints, and taskkill calls are recorded in order.
export function winHarness(rows, { listing } = {}) {
  const calls = [];
  const killed = [];
  const spawnSync = (cmd, args) => {
    calls.push({ cmd, args });
    if (cmd === "taskkill") {
      killed.push(Number(args[args.indexOf("/PID") + 1]));
      return { status: 0 };
    }
    if (listing) return listing(cmd, args);
    return { status: 0, stdout: rows.map((r) => r.join(" ")).join("\n") };
  };
  const listings = () => calls.filter((c) => c.cmd !== "taskkill");
  return { spawnSync, calls, killed, listings };
}
export const winOpts = (h, extra = {}) => ({ platform: "win32", spawnSync: h.spawnSync, now: 100_000, protect: [], ...extra });
