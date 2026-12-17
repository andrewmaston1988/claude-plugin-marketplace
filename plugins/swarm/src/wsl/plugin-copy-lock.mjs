// The fetch lock, as the copy pruner reads it: the shared timing, and whether a copy's
// recorded fetch lock still has a live owner — the same pid/start-time judgement the
// fetchers make, with the attempt age as the fallback when the instance cannot be checked.
import { spawnSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { pidAlive } from "../pid-alive.mjs";

// The fetch timing is one file the POSIX and Windows fetchers and this module read. All three
// keys are required: a partial file is reported once and treated as unknown timing, so no
// pending copy is pruned on a value that is not there.
const REQUIRED_LIMITS = ["FETCH_DEADLINE_S", "FETCH_LOCK_INIT_S", "FETCH_LOCK_GRACE_S"];
export function parseFetchLimits(text) {
  const values = Object.fromEntries(
    String(text ?? "")
      .split(/\r?\n/)
      .map((line) => /^\s*([A-Z_]+)\s*=\s*(\d+)\s*$/.exec(line))
      .filter(Boolean)
      .map((match) => [match[1], Number(match[2])]),
  );
  const bad = REQUIRED_LIMITS.filter((key) => !(Number.isFinite(values[key]) && values[key] > 0));
  return {
    values,
    error: bad.length ? `bin/fetch-limits.sh is missing or malformed: ${bad.join(", ")}` : null,
  };
}
const readLimits = () => {
  try {
    return parseFetchLimits(readFileSync(fileURLToPath(new URL("../../bin/fetch-limits.sh", import.meta.url)), "utf8"));
  } catch {
    return parseFetchLimits("");
  }
};
const parsedLimits = readLimits();
export const FETCH_LIMITS_ERROR = parsedLimits.error;
export const FETCH_DEADLINE_S = parsedLimits.values.FETCH_DEADLINE_S;
export const FETCH_LOCK_GRACE_S = parsedLimits.values.FETCH_LOCK_GRACE_S;
export const FETCH_LOCK_INIT_S = parsedLimits.values.FETCH_LOCK_INIT_S;

// The live process's own start time, spelled the way the fetcher records it on POSIX. Windows has
// no `ps`, so the instance cannot be checked there and the caller falls back to the attempt age.
function processStart(pid) {
  if (process.platform === "win32") return null;
  const r = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } });
  return r.status === 0 ? (r.stdout ?? "").trim().replace(/\s+/g, " ") || null : null;
}

// The owner record is read tolerantly: JSON, `key=value` lines, or `<pid> <start> <attempt>`.
export function parseLockRecord(text) {
  const out = {};
  let object = null;
  try {
    object = JSON.parse(text);
  } catch {
    object = null;
  }
  if (object && typeof object === "object") {
    out.pid = object.pid ?? object.PID;
    out.start = object.start ?? object.startTime ?? object.start_time ?? object.lstart;
    out.attempt = object.attempt ?? object.attemptedAt;
  } else {
    for (const line of String(text).split(/\r?\n/)) {
      const m = /^\s*([A-Za-z_][\w-]*)\s*[=:]\s*(.*?)\s*$/.exec(line);
      if (!m) continue;
      const key = m[1].toLowerCase();
      const value = m[2].replace(/^["']|["']$/g, "");
      if (key === "pid") out.pid = value;
      else if (/start|^lstart$/.test(key)) out.start = value;
      else if (/attempt/.test(key)) out.attempt = value;
    }
    if (out.pid === undefined) {
      const lines = String(text).trim().split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      const head = /^(\d+)\s*(.*)$/.exec(lines[0] ?? "");
      if (head) {
        out.pid = head[1];
        const tail = `${head[2]} ${lines.slice(1).join(" ")}`.trim().split(/\s+/).filter(Boolean);
        if (tail.length && /^\d{9,}$/.test(tail[tail.length - 1])) out.attempt = tail.pop();
        out.start = tail.join(" ");
      }
    }
  }
  return { pid: Number(out.pid) || 0, start: out.start == null ? null : String(out.start).trim().replace(/\s+/g, " "), attempt: Number(out.attempt) || 0 };
}

// The same pid/start-time check the fetch lock recovery uses, with age fallback only when the
// process instance cannot be checked at all.
export function lockHasLiveOwner(lock, { limitsError = FETCH_LIMITS_ERROR } = {}) {
  let ageMs;
  try {
    ageMs = Date.now() - statSync(lock).mtimeMs;
  } catch {
    return false;
  }
  let text;
  try {
    text = readFileSync(join(lock, "pid"), "utf8");
  } catch {
    return limitsError !== null || ageMs / 1000 < FETCH_LOCK_INIT_S;
  }
  const record = parseLockRecord(text);
  if (!record.pid || !pidAlive(record.pid)) return false;
  // Without the shared timing an owner's age cannot be judged, so the pending copy is kept.
  if (limitsError) return true;
  const start = processStart(record.pid);
  if (start !== null) return record.start !== null && start === record.start;
  const age = record.attempt ? Date.now() / 1000 - record.attempt : ageMs / 1000;
  return age <= FETCH_DEADLINE_S + FETCH_LOCK_GRACE_S;
}
