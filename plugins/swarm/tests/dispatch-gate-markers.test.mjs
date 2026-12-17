// Session markers under .sessions/<encoded>/: fixed basenames, containment for hostile
// ids, the directory-activity touch that protects a live session without refreshing a
// marker's age evidence, and the re-arm after a sweep. Split from dispatch-gate.test.mjs:
// that file was grown past the file-size bar by the cutover rows.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, ok } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { markerPath, groupingMarkerPath, shapeMarkerPath, readMarker, settleMarker, touchSessionActivity } from "../hooks/dispatch-gate.mjs";
import { releaseSessionLock, sessionDir, sessionDirName, trySessionLock } from "../src/session-dir.mjs";
import { swarmTempDir } from "../src/temp-dir.mjs";
import { ackTargets } from "../hooks/skill-ack.mjs";

const HOOKS = fileURLToPath(new URL("../hooks/", import.meta.url));
const DAY_MS = 24 * 60 * 60 * 1000;

function runHook(hook, payload, env = {}) {
  return spawnSync(process.execPath, [join(HOOKS, hook)], {
    input: JSON.stringify(payload),
    env: { ...process.env, ...env },
    encoding: "utf8",
  });
}

function denyOf(res) {
  return JSON.parse(res.stdout).hookSpecificOutput;
}

// ---- Session markers under .sessions/<encoded>/ ----
// The payload id is used verbatim by the gate (`session_id`, or the Antigravity adapter's
// unchecked `conversationId`), so it must never become a filename. Every marker lives in
// one deterministic, filesystem-safe directory with a fixed basename.

const MARKER_NAMES = ["skill-ack", "grouping-ack", "shape-ack"];

test("the three markers sit under .sessions/<encoded>/ with fixed basenames, never the home root", () => {
  const home = swarmTempDir("gate-sessions-");
  try {
    const id = "sess-1";
    for (const [fn, name] of [[markerPath, "skill-ack"], [groupingMarkerPath, "grouping-ack"], [shapeMarkerPath, "shape-ack"]]) {
      const p = fn(id, home);
      equal(p, join(sessionDir(home, id), name));
      equal(dirname(p), sessionDir(home, id), "the directory is the encoded session directory");
      equal(basename(p), name, "the basename is fixed");
    }
    equal(dirname(sessionDir(home, id)), join(home, ".sessions"));

    settleMarker({ recordToken: "abc123" }, markerPath(id, home), home);
    ok(existsSync(join(sessionDir(home, id), "skill-ack")), "the marker write lands in the session directory");
    equal(readdirSync(home).filter((n) => MARKER_NAMES.some((m) => n.startsWith(`.${m}-`))).length, 0,
      "no old-root marker name appears at the home root");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// A Windows device name cannot be a directory, and two ids that differ only by case are
// one directory on a case-insensitive volume. Hashing every id keeps both classes safe
// and distinct, so the marker write succeeds for each.
test("device-name and case-only ids still write inside the encoded directory", () => {
  const home = swarmTempDir("gate-device-");
  try {
    for (const id of ["CON", "NUL", "COM1", "ABC", "abc"]) {
      const p = markerPath(id, home);
      settleMarker({ recordToken: "tok" }, p, home);
      ok(existsSync(p), `${id}: the marker write succeeds`);
      equal(dirname(p), sessionDir(home, id), `${id}: the path is the encoded directory`);
      ok(sessionDirName(id) !== id, `${id}: the raw id is never the directory name`);
    }
    ok(sessionDirName("ABC") !== sessionDirName("abc"), "case-distinct ids stay distinct");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a separator-bearing session id writes only inside the exact encoded directory", () => {
  const home = swarmTempDir("gate-escape-");
  try {
    for (const id of ["../../escape", "a/b", "..", "C:\\temp\\x"]) {
      const dir = sessionDir(home, id);
      for (const p of [markerPath(id, home), groupingMarkerPath(id, home), shapeMarkerPath(id, home)]) {
        equal(dirname(p), dir, `${id}: the path stays in the encoded directory`);
        equal(dirname(dir), join(home, ".sessions"), `${id}: the encoded directory stays under .sessions`);
        ok(MARKER_NAMES.includes(basename(p)), `${id}: fixed basename, got ${basename(p)}`);
        ok(!basename(p).includes("/") && !basename(p).includes("\\"), `${id}: no separator in the basename`);
        ok(!basename(p).includes(id), `${id}: the raw id is never interpolated into a filename`);
      }
      settleMarker({ recordToken: "tok" }, markerPath(id, home), home);
      ok(existsSync(join(dir, "skill-ack")));
    }
    equal(existsSync(join(home, "escape")), false, "nothing escaped above .sessions");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// skill-ack is the writer that arms the gate; after the mapping change its own write must
// land in the encoded directory too, with no raw id anywhere in the path.
test("skill-ack writes its marker inside the encoded directory for an escaping id", () => {
  const home = swarmTempDir("gate-skill-ack-");
  try {
    const id = "../../escape";
    const res = runHook("skill-ack.mjs", { session_id: id, tool_name: "Skill", tool_input: { skill: "swarm" } }, { SWARM_HOME: home });
    equal(res.status, 0);
    ok(existsSync(join(sessionDir(home, id), "skill-ack")), "the armed marker is written under .sessions/<encoded>/");
    equal(existsSync(join(home, "escape")), false, "the raw id never creates a directory above .sessions");
    equal(ackTargets({ session_id: id, tool_name: "Skill", tool_input: { skill: "swarm" } })[0],
      join(sessionDir(process.env.SWARM_HOME, id), "skill-ack"), "ackTargets resolves the same path");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// Activity is recorded on the session directory, never on the ack marker: reading a spent
// token is an age decision over the marker's own mtime, so refreshing the marker would
// resurrect a spent stamp whose stamp file was swept.
test("a dispatch touches the session directory's mtime and never the ack marker's", () => {
  const home = swarmTempDir("gate-touch-");
  try {
    const id = "sess-touch";
    const marker = markerPath(id, home);
    settleMarker({ recordToken: "abc123" }, marker, home);
    const dir = sessionDir(home, id);
    const old = new Date(Date.now() - 30 * DAY_MS);
    utimesSync(marker, old, old);
    utimesSync(dir, old, old);
    const markerBefore = statSync(marker).mtimeMs;

    touchSessionActivity(home, id);

    ok(statSync(dir).mtimeMs > Date.now() - 5000, "the session directory records the activity");
    equal(statSync(marker).mtimeMs, markerBefore, "the marker's age evidence is untouched");
    equal(readMarker(marker, home).spent, true, "a swept-stamp token still reads spent");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a session that has never armed still gets its directory touched without an error", () => {
  const home = swarmTempDir("gate-touch-new-");
  try {
    const id = "brand-new";
    equal(existsSync(sessionDir(home, id)), false);
    touchSessionActivity(home, id);
    equal(existsSync(sessionDir(home, id)), true, "a first dispatch creates the ordinary session directory");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a first dispatch with no session directory still emits the deny decision", () => {
  const home = swarmTempDir("gate-first-");
  try {
    const res = runHook("dispatch-gate.mjs", {
      session_id: "never-armed",
      tool_input: { command: "swarm run manifest.json" },
    }, { SWARM_HOME: home });
    equal(res.status, 0);
    const out = denyOf(res);
    equal(out.permissionDecision, "deny");
    ok(/swarm skill/i.test(out.permissionDecisionReason), out.permissionDecisionReason);
    ok(existsSync(sessionDir(home, "never-armed")), "the dispatch activity touch ran");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// A touch that cannot create the directory (the home is a file here) must be swallowed:
// letting it escape would reach main().catch(() => exit 0) and fail open with no denial.
test("a failed session-directory touch still reaches the denial, never the fail-open exit", () => {
  const parent = swarmTempDir("gate-touch-fail-");
  try {
    const asFile = join(parent, "not-a-dir");
    writeFileSync(asFile, "");
    const res = runHook("dispatch-gate.mjs", {
      session_id: "sess-x",
      tool_input: { command: "swarm run manifest.json" },
    }, { SWARM_HOME: asFile });
    equal(res.status, 0);
    equal(denyOf(res).permissionDecision, "deny", res.stdout || res.stderr);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

// A token-bearing marker older than the stamp sweep age, whose spent stamp was swept, is
// spent. A dispatch touches the directory first; that must not make the token read unspent.
test("a spent marker whose stamp was swept stays spent even when the dispatch touches the session", () => {
  const home = swarmTempDir("gate-spent-touch-");
  try {
    const id = "sess-spent-touch";
    const dir = sessionDir(home, id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(markerPath(id, home), JSON.stringify({ token: "abc123abc123" }));
    writeFileSync(groupingMarkerPath(id, home), "1");
    writeFileSync(shapeMarkerPath(id, home), "1");
    const old = new Date(Date.now() - 2 * DAY_MS);
    utimesSync(markerPath(id, home), old, old);

    const res = runHook("dispatch-gate.mjs", {
      session_id: id,
      tool_input: { command: "swarm run manifest.json" },
    }, { SWARM_HOME: home });
    equal(res.status, 0);
    equal(denyOf(res).permissionDecision, "deny", "the swept stamp forces a re-arm");
    equal(existsSync(markerPath(id, home)), false, "the spent marker is cleared");
    ok(existsSync(dir), "the session directory survives the activity touch");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// After an idle session's directory is swept, one skill invocation re-arms the gate at the
// new path — the refused session's documented way back.
test("a swept session re-arms by invoking the skill again at the new path", () => {
  const home = swarmTempDir("gate-rearm-");
  try {
    const id = "idle-session";
    const res = runHook("skill-ack.mjs", { session_id: id, tool_name: "Skill", tool_input: { skill: "swarm:swarm" } }, { SWARM_HOME: home });
    equal(res.status, 0);
    const armed = readMarker(markerPath(id, home), home);
    equal(armed.exists, true);
    equal(armed.spent, false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// The sweep and every marker writer contend on one per-session lock. A writer must not
// write into a directory the sweep holds, or its marker can be removed with the directory.
test("settleMarker waits on the session lock the sweep holds", (t) => {
  const home = swarmTempDir("marker-lock-");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const id = "locked-marker";
  const marker = markerPath(id, home);
  const sweep = trySessionLock(home, sessionDirName(id));
  ok(sweep, "the sweep holds the lock");
  try {
    settleMarker({ recordToken: "tok" }, marker, home, { sessionId: id });
    equal(existsSync(marker), false, "no marker is written under a held lock");
  } finally { releaseSessionLock(sweep); }
  settleMarker({ recordToken: "tok" }, marker, home, { sessionId: id });
  ok(existsSync(marker), "the write lands once the lock is free");
});

test("skill-ack waits on the session lock the sweep holds before arming", (t) => {
  const home = swarmTempDir("ack-lock-");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const id = "locked-ack";
  const payload = { tool_name: "Skill", tool_input: { skill: "swarm" }, session_id: id };
  const sweep = trySessionLock(home, sessionDirName(id));
  ok(sweep, "the sweep holds the lock");
  try {
    equal(runHook("skill-ack.mjs", payload, { SWARM_HOME: home }).status, 0);
    equal(existsSync(markerPath(id, home)), false, "no arming marker under a held lock");
  } finally { releaseSessionLock(sweep); }
  equal(runHook("skill-ack.mjs", payload, { SWARM_HOME: home }).status, 0);
  ok(existsSync(markerPath(id, home)), "the marker is written once the lock is free");
});

// A confirm passes only once its token is on disk. When the token write times out on the
// session lock, the bare armed marker survives; passing would let one skill invocation
// authorise every later dispatch, so the gate must refuse and leave the ack retryable.
test("a confirm whose token write contends the session lock is refused and stays retryable", (t) => {
  const home = swarmTempDir("gate-record-lock-");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const id = "confirm-lock";
  const marker = markerPath(id, home);
  mkdirSync(dirname(marker), { recursive: true });
  writeFileSync(marker, String(Date.now()));
  writeFileSync(groupingMarkerPath(id, home), "1");
  writeFileSync(shapeMarkerPath(id, home), "1");
  const payload = { session_id: id, tool_input: { command: "swarm run manifest.json --confirm tok123", run_in_background: true } };

  const held = trySessionLock(home, sessionDirName(id));
  ok(held, "the sweep holds the session lock");
  try {
    const denied = runHook("dispatch-gate.mjs", payload, { SWARM_HOME: home });
    equal(denied.status, 0);
    equal(denyOf(denied).permissionDecision, "deny", "a confirm cannot pass without consuming its ack");
    equal(readMarker(marker, home).token, null, "the marker stays the bare armed marker");
  } finally { releaseSessionLock(held); }

  const passed = runHook("dispatch-gate.mjs", payload, { SWARM_HOME: home });
  equal(passed.status, 0);
  equal(passed.stdout, "", "the retry passes once the lock is free");
  equal(readMarker(marker, home).token, "tok123", "the retry records the token");
});
