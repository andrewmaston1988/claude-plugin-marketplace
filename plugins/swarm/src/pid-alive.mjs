// One liveness probe for every recorded pid — an engine's lock owner and a fetch lock's
// owner alike. kill(pid, 0) throws ESRCH for a pid whose process is gone, and EPERM for
// one that exists but cannot be signalled. A permission failure is not death, so only
// ESRCH — and a null pid — reads as gone; anything else stays alive. Taking over a live
// owner is the unsafe direction, so refusing whenever in doubt is the rule.
export function pidAlive(pid, kill = (p, signal) => process.kill(p, signal)) {
  if (pid === null || pid === undefined) return false;
  try {
    kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== "ESRCH";
  }
}
