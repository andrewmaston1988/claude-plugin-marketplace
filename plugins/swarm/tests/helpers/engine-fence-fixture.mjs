// Shared fixture constants and helpers for the engine-fence test suites.
import { utimesSync, writeFileSync } from "node:fs";
import { mutationLockPath } from "../../src/engine-claim-guard.mjs";

export const DEAD_OWNER = 999_999;

export function writeMutexLine(dir, { pid, host, ageMs = 60_000, line } = {}) {
  const p = mutationLockPath(dir);
  writeFileSync(p, line ?? `${new Date().toISOString()} ${pid} ${host}\n`);
  const old = new Date(Date.now() - ageMs);
  utimesSync(p, old, old);
}
