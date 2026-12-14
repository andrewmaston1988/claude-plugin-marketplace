// Spent confirm stamps: an accepted confirm token is stamped here, so dispatch-gate can tell a
// dispatched marker from a refused one. Node builtins only — the Bash hook must not load validated.mjs.
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";

// Stamps older than this are swept; a token-bearing marker older than this is treated as spent.
export const SPENT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

// Tokens are minted as 12 lowercase hex chars. Anything else — a legacy bare-number
// marker's contents, an empty string, a path — is not a token and never becomes a path.
function isToken(token) {
  return typeof token === "string" && /^[A-Za-z0-9_-]+$/.test(token);
}

export function spentDir(home) {
  return join(home, "validated", "spent");
}

export function spentPath(home, token) {
  return join(spentDir(home), token);
}

// Written tmp-then-rename: a reader never sees a half-written stamp, and a failure
// leaves no stamp rather than a truncated one. A stamp we cannot write must never fail
// the confirm it belongs to — the run is already accepted; the gate falls back to the
// old behaviour (the marker looks unspent) rather than the engine dying.
export function markSpent(home, token) {
  if (!isToken(token)) return false;
  const path = spentPath(home, token);
  try {
    mkdirSync(spentDir(home), { recursive: true });
    const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    writeFileSync(tmp, "");
    renameSync(tmp, path);
    return true;
  } catch {
    return false;
  }
}

export function isSpent(home, token) {
  return isToken(token) && existsSync(spentPath(home, token));
}

export function clearSpent(home, token) {
  if (!isToken(token)) return;
  try {
    rmSync(spentPath(home, token), { force: true });
  } catch {
    /* a stamp we cannot remove is swept later; never wedge the hook */
  }
}

// Stamps belong to tokens that can no longer be presented (the token file was deleted
// on consumption), so nothing else will ever clear them. Sweep the old ones on the next
// preview; ignore a missing dir and per-entry errors (a concurrent clear may win).
export function sweepSpent(home, maxAgeMs) {
  let entries;
  try {
    entries = readdirSync(spentDir(home));
  } catch {
    return;
  }
  const cutoff = Date.now() - maxAgeMs;
  for (const entry of entries) {
    const path = join(spentDir(home), entry);
    try {
      const stat = statSync(path);
      if (stat.isFile() && stat.mtimeMs < cutoff) rmSync(path, { force: true });
    } catch {
      /* already gone, or not ours — leave it */
    }
  }
}
