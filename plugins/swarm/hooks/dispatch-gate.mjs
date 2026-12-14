#!/usr/bin/env node
// PreToolUse hook on Bash: guards `swarm.mjs run`. Keyed on the command, not on SKILL.md prose,
// because a session running an inherited raw command never reads the prose.
// A dispatch needs Skill(swarm:swarm) plus both grouping skills invoked this session, and a
// `--confirm` must be bare and backgrounded; a preview's no-pipe rule lives in output-guard.mjs.
//
// The swarm marker is consent to spend: a passing confirm records its token, and once the engine
// accepts it (a spent stamp) the next run needs the skill again; a refused confirm stays retryable.
// Standing mode records no token. The grouping markers are never consumed.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { randomBytes } from "node:crypto";
import { swarmSubcommandRe } from "./swarm-command.mjs";
import { SPENT_MAX_AGE_MS, isSpent } from "../src/spent-tokens.mjs";

const SWARM_HOME = process.env.SWARM_HOME || path.join(os.homedir(), ".swarm");
const CONFIG = path.join(SWARM_HOME, "config.json");

function readJSON(p) {
  try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return null; }
}

export function markerPath(sessionId, home = SWARM_HOME) {
  return path.join(home, `.skill-ack-${sessionId}`);
}

export function groupingMarkerPath(sessionId, home = SWARM_HOME) {
  return path.join(home, `.grouping-ack-${sessionId}`);
}

export function shapeMarkerPath(sessionId, home = SWARM_HOME) {
  return path.join(home, `.shape-ack-${sessionId}`);
}

// The engine word and its anchor live in swarm-command.mjs, shared with output-guard.
// No line-break position: a multi-line commit body can start a line with `swarm run:`.
const DISPATCH_RE = swarmSubcommandRe("run", { lineBreak: false });

// `--confirm <token>` or `--confirm=<token>`; the token is what the marker records so a
// later run can ask whether that dispatch was accepted. The last match wins and quotes
// are stripped, because the shell hands the engine the bare last value.
const CONFIRM_RE = /(?:^|\s)--confirm(?:=|\s+)(\S+)/g;

function confirmToken(cmd) {
  const matches = [...cmd.matchAll(CONFIRM_RE)];
  if (matches.length === 0) return null;
  return matches[matches.length - 1][1].replace(/^(["'])(.*)\1$/, "$2");
}

// The marker is either a bare number (written by skill-ack.mjs: armed, no dispatch
// recorded yet) or `{"token":"…"}` (written by a passing confirm). Only the latter can
// be spent. An empty, numeric, non-object or unparseable file is armed with no token —
// a legacy marker from before this change must keep working, not block.
export function readMarker(marker, home = SWARM_HOME, now = Date.now()) {
  let raw;
  try {
    raw = fs.readFileSync(marker, "utf8");
  } catch {
    return { exists: false, token: null, spent: false };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { exists: true, token: null, spent: false };
  }
  const token = parsed !== null && typeof parsed === "object" && typeof parsed.token === "string" ? parsed.token : null;
  if (token === null) return { exists: true, token, spent: false };
  // Past the sweep age its stamp may be gone, so an old token marker cannot prove it was refused.
  return { exists: true, token, spent: isSpent(home, token) || expired(marker, now) };
}

function expired(marker, now) {
  try {
    return now - fs.statSync(marker).mtimeMs > SPENT_MAX_AGE_MS;
  } catch {
    return false;
  }
}

function writeMarker(marker, text) {
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  const tmp = `${marker}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, marker);
}

// Act on a gate decision. A spent marker is removed from disk the first time the gate
// sees it, so the cost is one blocked dispatch, not one blocked Bash call. A passing
// confirm records its token in the marker; a preview leaves the marker as it found it.
export function settleMarker(decision, marker, home = SWARM_HOME) {
  if (decision.recordToken) {
    try {
      writeMarker(marker, JSON.stringify({ token: decision.recordToken }));
    } catch {
      /* a marker we cannot write blocks the next run, never the session */
    }
    return;
  }
  if (decision.clearMarker) {
    try {
      fs.unlinkSync(marker);
    } catch {
      /* already gone */
    }
  }
}

// Shell decorations that steal the stream from the operator.
const PIPE_RE = /\|/;
const REDIRECT_RE = /\d?>>?(?![=])/; // > >> 2> — not >=
const NOHUP_RE = /(^|\s|;|&&)nohup\s/;
const TRAILING_AMP_RE = /&\s*$/;

const SKILL_HINT =
  'Invoke the swarm skill first (Skill(swarm:swarm); under Codex, read skills/swarm/SKILL.md) — it carries the offer gate (the user must approve the manifest and model mix BEFORE anything spends) and the dispatch rules. The skill was not invoked in this session. If you inherited this command from a handover or a previous session, that is exactly the case this gate exists for: the command came without the rules that govern it.';

const GROUPING_WHY =
  "a manifest authored without them is shaped by the plan's narrative, not by its files";

const UNDECORATED =
  "no pipe, no redirect, no nohup, no trailing &. The live progress frames are the operator's only view of a run that may spend millions of tokens, and a decorated dispatch buffers them into nothing.";

const BARE_HINT = `Dispatch the engine BARE via Bash with run_in_background: true — ${UNDECORATED} "Keeping the tool result tidy" is already solved by run_in_background: the frames never enter the transcript.`;

const CODEX_BARE_HINT = `Dispatch the engine BARE — ${UNDECORATED}`;

// Codex has no run_in_background, so the background rule cannot apply there; its hook
// payloads carry turn_id and model, which Claude's do not. Env cannot tell the hosts
// apart: a Codex launched from a Claude session inherits CLAUDECODE=1.
export function isCodexPayload(payload) {
  return typeof payload?.turn_id === "string" && typeof payload?.model === "string";
}

// Pure decision, so the harness is not needed to test it.
export function gateDispatch({ command, runInBackground, markerExists, markerSpent = false, groupingMarkerExists, shapeMarkerExists, standingMode, codex = false }) {
  const cmd = String(command || "");
  if (!DISPATCH_RE.test(cmd)) return { block: false };
  const token = confirmToken(cmd);
  const confirmed = token !== null;

  // A spent marker means the dispatch its token recorded really happened; settleMarker
  // deletes it, and until a skill invocation re-arms the marker the session has no
  // consent to spend. The stamp stays for the sweep: another marker may share the token.
  if (!markerExists || markerSpent) {
    return { block: true, reason: `A swarm run requires the swarm skill. ${SKILL_HINT}`, ...(markerSpent ? { clearMarker: true } : {}) };
  }

  const missingGrouping = [];
  if (!groupingMarkerExists) missingGrouping.push("swarm:orchestrating-agents");
  if (!shapeMarkerExists) missingGrouping.push("swarm:executing-swarms");
  if (missingGrouping.length) {
    return {
      block: true,
      reason: `A swarm run requires ${missingGrouping.join(" and ")} to have been invoked this session. ${GROUPING_WHY}.`,
    };
  }

  // Previews spend nothing and may write their own output; output-guard.mjs carries
  // their no-pipe rule. Only a confirm dispatch owns the live stream we must protect.
  if (confirmed) {
    const offences = [];
    if (PIPE_RE.test(cmd)) offences.push("a pipe (|)");
    if (REDIRECT_RE.test(cmd)) offences.push("a redirect (> / >> / 2>&1)");
    if (NOHUP_RE.test(cmd)) offences.push("nohup");
    if (TRAILING_AMP_RE.test(cmd)) offences.push("a trailing & (shell background)");
    if (offences.length) {
      return {
        block: true,
        reason: `This swarm dispatch is decorated with ${offences.join(" and ")}. ${codex ? CODEX_BARE_HINT : BARE_HINT}`,
      };
    }
  }

  if (confirmed && !codex && runInBackground !== true) {
    return {
      block: true,
      reason: `This swarm dispatch is in the foreground: it will block the session for the length of the run and bury the live frames in a tool result — the same harm as a pipe. Re-issue it with run_in_background: true. ${BARE_HINT}`,
    };
  }

  // One skill invocation authorises one dispatch. A passing confirm records its token
  // so the marker reads as spent once the engine accepts it — unless the standing
  // arrangement is already the consent, in which case the marker stays armed.
  return { block: false, recordToken: confirmed && !standingMode ? token : null };
}

async function main() {
  let stdin = "";
  process.stdin.setEncoding("utf8");
  for await (const c of process.stdin) stdin += c;

  let payload;
  try { payload = JSON.parse(stdin); } catch { process.exit(0); } // fail open

  const input = payload?.tool_input || {};
  const sessionId = String(payload?.session_id || "");
  if (!sessionId) process.exit(0); // fail open — cannot locate a marker without it

  const marker = markerPath(sessionId);
  const markerState = readMarker(marker);
  const decision = gateDispatch({
    command: input.command,
    runInBackground: input.run_in_background === true,
    markerExists: markerState.exists && !markerState.spent,
    markerSpent: markerState.spent,
    groupingMarkerExists: fs.existsSync(groupingMarkerPath(sessionId)),
    shapeMarkerExists: fs.existsSync(shapeMarkerPath(sessionId)),
    standingMode: readJSON(CONFIG)?.swarm?.always === true,
    codex: isCodexPayload(payload),
  });

  // Settle even when blocking: a spent marker and its stamp are cleared here so they
  // do not cost one blocked dispatch per Bash call.
  settleMarker(decision, marker);

  if (decision.block) {
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: decision.reason,
      },
    }));
    process.exit(0);
  }

  process.exit(0);
}

// Only run as a hook, never on import from the tests.
if (process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]))) {
  main().catch(() => process.exit(0)); // never wedge the session
}
