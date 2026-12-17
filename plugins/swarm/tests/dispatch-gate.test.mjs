import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, ok } from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { gateDispatch, markerPath, groupingMarkerPath, shapeMarkerPath, readMarker, settleMarker } from "../hooks/dispatch-gate.mjs";
import { swarmTempDir } from "../src/temp-dir.mjs";
import { shouldAck, ackTargets } from "../hooks/skill-ack.mjs";

// A session that never invokes the swarm skill is bound by nothing in it. The
// observed vector is a raw `swarm.mjs run …` copied into a STATE handover and
// executed by a session that never opens the skill — so the gate must fire on the
// command itself, the one thing every path through the bypass has in common.
// Each case below pins a violation observed on 2026-07-12 (long-night P5 review).

const RUN = 'node "C:/p/swarm/scripts/swarm.mjs" run p5-review';
const CONFIRM = `${RUN} --confirm abc123`;

test("gate ignores the free subcommands — they spend nothing", () => {
  for (const command of [
    'node swarm.mjs status C:/runs/p5-review-1 --watch',
    "node swarm.mjs validate p5-review",
    "node swarm.mjs models",
    "node swarm.mjs list",
    "node swarm.mjs serve --daemon",
    'node swarm.mjs ask C:/runs/x find-a "what did you mean"',
  ]) {
    equal(gateDispatch({ command, runInBackground: false, markerExists: false }).block, false, command);
  }
});

test("gate ignores commands that have nothing to do with the engine", () => {
  equal(gateDispatch({ command: "git status", runInBackground: false, markerExists: false }).block, false);
  equal(gateDispatch({ command: "npm run swarm", runInBackground: false, markerExists: false }).block, false);
});

// Failure 1: dispatched a 9-leaf, 6.56M-token run with no offer gate, because the
// skill — which carries the gate — was never loaded.
test("gate BLOCKS a run with no skill marker, and names the skill", () => {
  const r = gateDispatch({ command: RUN, runInBackground: true, markerExists: false });
  equal(r.block, true);
  ok(/swarm:swarm/.test(r.reason), r.reason);
  ok(/skill/i.test(r.reason), r.reason);
});

// Row 12: these pins are confirm dispatches; a preview's no-pipe rule belongs to output-guard.
test("row 12: gate BLOCKS a decorated confirm and names the offence", () => {
  const cases = [
    [`${CONFIRM} | tail -40`, /pipe/i],
    [`${CONFIRM} > log 2>&1`, /redirect/i],
    [`${CONFIRM} >> run.log`, /redirect/i],
    [`nohup ${CONFIRM} &`, /nohup|background/i],
    [`${CONFIRM} &`, /background|&/],
    [`${CONFIRM} | grep ok`, /pipe/i],
  ];
  for (const [command, re] of cases) {
    const r = gateDispatch({ command, runInBackground: true, markerExists: true, groupingMarkerExists: true, shapeMarkerExists: true });
    equal(r.block, true, `must block: ${command}`);
    ok(re.test(r.reason), `reason must name the offence for "${command}": ${r.reason}`);
  }
});

// A foreground dispatch buries the live frames in a tool result — same harm as a pipe.
test("gate BLOCKS a foreground confirm even with a marker", () => {
  const r = gateDispatch({ command: CONFIRM, runInBackground: false, markerExists: true, groupingMarkerExists: true, shapeMarkerExists: true });
  equal(r.block, true);
  ok(/run_in_background/.test(r.reason), r.reason);
});


test("row 3c: foreground preview passes and records no token", () => {
  const r = gateDispatch({ command: RUN, runInBackground: false, markerExists: true, groupingMarkerExists: true, shapeMarkerExists: true });
  equal(r.block, false);
  equal(r.recordToken, null);
});

test("row 3c: foreground confirm is blocked and background confirm records its token", () => {
  const foreground = gateDispatch({ command: CONFIRM, runInBackground: false, markerExists: true, groupingMarkerExists: true, shapeMarkerExists: true });
  equal(foreground.block, true);
  ok(/run_in_background/.test(foreground.reason), foreground.reason);
  const background = gateDispatch({ command: CONFIRM, runInBackground: true, markerExists: true, groupingMarkerExists: true, shapeMarkerExists: true });
  equal(background.block, false);
  equal(background.recordToken, "abc123");
});

// The happy path must actually pass, or the gate is just a wall.
test("gate PASSES a bare backgrounded confirm with all three markers, and records only the confirm's token", () => {
  const r = gateDispatch({ command: CONFIRM, runInBackground: true, markerExists: true, groupingMarkerExists: true, shapeMarkerExists: true });
  equal(r.block, false);
  equal(r.recordToken, "abc123", "one skill invocation authorises one dispatch");
});

// Under standing mode (swarm.always) the swarm skill is invoked once and stays
// invoked: re-reading ~10k tokens of skill before every dispatch buys nothing, and
// recording a token so the next run blocks forces exactly that.
test("standing mode RECORDS no token after a passing confirm", () => {
  const r = gateDispatch({ command: CONFIRM, runInBackground: true, markerExists: true, groupingMarkerExists: true, shapeMarkerExists: true, standingMode: true });
  equal(r.block, false);
  equal(r.recordToken, null, "standing mode must not record a dispatch token");
});

// Standing off or absent is unchanged: one invocation authorises one dispatch.
test("with standing mode off or absent the confirm token is recorded per dispatch", () => {
  for (const standingMode of [false, undefined]) {
    const r = gateDispatch({ command: CONFIRM, runInBackground: true, markerExists: true, groupingMarkerExists: true, shapeMarkerExists: true, standingMode });
    equal(r.block, false, `standingMode=${standingMode}`);
    equal(r.recordToken, "abc123", `standingMode=${standingMode}`);
  }
});

// A dispatch that never got past the gate must not spend the marker — otherwise a
// blocked pipe would silently disarm the next (correct) attempt.
test("a blocked dispatch never records a token", () => {
  for (const args of [
    { command: `${CONFIRM} | tail -5`, runInBackground: true, markerExists: true, groupingMarkerExists: true, shapeMarkerExists: true },
    { command: CONFIRM, runInBackground: false, markerExists: true, groupingMarkerExists: true, shapeMarkerExists: true },
    { command: RUN, runInBackground: true, markerExists: false, groupingMarkerExists: true, shapeMarkerExists: true },
  ]) {
    const r = gateDispatch(args);
    equal(r.block, true);
    ok(!r.recordToken, `blocked dispatch must not record a token: ${args.command}`);
  }
});

// Row 11: a preview spends nothing. The redirect in `> out.txt` (SKILL.md step 4) and
// a sibling heredoc's `cat > f` are the author's own files, not a stolen live stream;
// output-guard.mjs carries the no-pipe rule for previews.
test("row 11: a preview with a redirect or a sibling heredoc passes the gate", () => {
  for (const command of [
    `${RUN} > out.txt`,
    `${RUN}; cat > notes.txt <<'EOF'\nhello\nEOF`,
  ]) {
    const r = gateDispatch({ command, runInBackground: false, markerExists: true, groupingMarkerExists: true, shapeMarkerExists: true });
    equal(r.block, false, command);
  }
});

// Row 8: a refused confirm never reaches consumeToken, so no stamp is written. The
// marker stays armed and the retry — same token or a fresh one — passes the gate.
test("row 8: a confirm refused for a stale token leaves the marker usable", () => {
  const home = swarmTempDir("gate-refused-");
  try {
    const marker = markerPath("sess-8", home);
    const first = gateDispatch({ command: CONFIRM, runInBackground: true, markerExists: true, groupingMarkerExists: true, shapeMarkerExists: true });
    equal(first.block, false);
    equal(first.recordToken, "abc123");
    settleMarker(first, marker, home);

    const state = readMarker(marker, home);
    equal(state.exists, true);
    equal(state.token, "abc123");
    equal(state.spent, false, "a refused confirm writes no stamp");

    const retry = gateDispatch({
      command: CONFIRM,
      runInBackground: true,
      markerExists: state.exists && !state.spent,
      markerSpent: state.spent,
      groupingMarkerExists: true,
      shapeMarkerExists: true,
    });
    equal(retry.block, false, "the retry after a refusal must pass");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// Row 9: the engine accepted the confirm and stamped its token. The next run — preview
// or confirm — must demand a fresh skill invocation, and the spent marker is swept so
// the cost is one blocked dispatch, not one per Bash call.
test("row 9: after an accepted confirm the next run, preview or confirm, is blocked", () => {
  const home = swarmTempDir("gate-spent-");
  try {
    const marker = markerPath("sess-9", home);
    const accepted = gateDispatch({ command: CONFIRM, runInBackground: true, markerExists: true, groupingMarkerExists: true, shapeMarkerExists: true });
    settleMarker(accepted, marker, home);
    const stamp = join(home, "validated", "spent", accepted.recordToken);
    mkdirSync(join(home, "validated", "spent"), { recursive: true });
    writeFileSync(stamp, "");

    const state = readMarker(marker, home);
    equal(state.spent, true, "the accepted token is stamped spent");
    for (const command of [RUN, CONFIRM]) {
      const r = gateDispatch({
        command,
        runInBackground: true,
        markerExists: state.exists && !state.spent,
        markerSpent: state.spent,
        groupingMarkerExists: true,
        shapeMarkerExists: true,
      });
      equal(r.block, true, command);
      ok(/swarm skill/i.test(r.reason), r.reason);
      settleMarker(r, marker, home);
    }
    equal(existsSync(marker), false, "acting on a spent marker deletes it");
    equal(existsSync(stamp), true, "its stamp stays for the sweep");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// Row 18: the marker file format — a bare number from skill-ack.mjs is armed with no
// token, a passing confirm records {token}, and a spent marker is deleted.
test("row 18: a bare-number marker reads as armed with no token", () => {
  const home = swarmTempDir("gate-legacy-");
  try {
    const marker = markerPath("sess-18a", home);
    mkdirSync(dirname(marker), { recursive: true });
    writeFileSync(marker, String(Date.now()), "utf8");
    const state = readMarker(marker, home);
    equal(state.exists, true);
    equal(state.token, null);
    equal(state.spent, false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("row 18: a passing confirm writes {token} into the marker", () => {
  const home = swarmTempDir("gate-record-");
  try {
    const marker = markerPath("sess-18b", home);
    mkdirSync(dirname(marker), { recursive: true });
    writeFileSync(marker, String(Date.now()), "utf8");
    settleMarker({ block: false, recordToken: "abc123" }, marker, home);
    equal(JSON.parse(readFileSync(marker, "utf8")).token, "abc123");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("row 18: clearing one session's spent marker leaves another marker with the same token spent", () => {
  const home = swarmTempDir("gate-clear-");
  try {
    const marker = markerPath("sess-18c", home);
    const other = markerPath("sess-18d", home);
    mkdirSync(join(home, "validated", "spent"), { recursive: true });
    mkdirSync(dirname(marker), { recursive: true });
    mkdirSync(dirname(other), { recursive: true });
    writeFileSync(marker, JSON.stringify({ token: "abc123" }));
    writeFileSync(other, JSON.stringify({ token: "abc123" }));
    writeFileSync(join(home, "validated", "spent", "abc123"), "");
    equal(readMarker(marker, home).spent, true);
    const blocked = gateDispatch({ command: RUN, runInBackground: true, markerExists: true, markerSpent: true, groupingMarkerExists: true, shapeMarkerExists: true });
    settleMarker(blocked, marker, home);
    equal(existsSync(marker), false);
    equal(readMarker(other, home).spent, true, "the other session's consent stays spent");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// The grouping skills are reading, not consent — the swarm marker guards spend,
// these guard whether the manifest was shaped by the plan's files or its narrative.
test("gate BLOCKS with the swarm marker present but the grouping marker missing, naming orchestrating-agents", () => {
  const r = gateDispatch({ command: RUN, runInBackground: true, markerExists: true, groupingMarkerExists: false, shapeMarkerExists: true });
  equal(r.block, true);
  ok(/swarm:orchestrating-agents/.test(r.reason), r.reason);
  ok(!/swarm:executing-swarms/.test(r.reason), r.reason);
});

test("gate BLOCKS with the swarm marker present but the shape marker missing, naming executing-swarms", () => {
  const r = gateDispatch({ command: RUN, runInBackground: true, markerExists: true, groupingMarkerExists: true, shapeMarkerExists: false });
  equal(r.block, true);
  ok(/swarm:executing-swarms/.test(r.reason), r.reason);
  ok(!/swarm:orchestrating-agents/.test(r.reason), r.reason);
});

test("gate BLOCKS naming both grouping skills when both markers are missing", () => {
  const r = gateDispatch({ command: RUN, runInBackground: true, markerExists: true, groupingMarkerExists: false, shapeMarkerExists: false });
  equal(r.block, true);
  ok(/swarm:orchestrating-agents/.test(r.reason), r.reason);
  ok(/swarm:executing-swarms/.test(r.reason), r.reason);
});

// The phrase can appear anywhere in a Bash command that just happens to quote it —
// a PR body, a commit message — without that being a dispatch. The gate must key on
// the engine path being the command word, not on the phrase appearing anywhere.
test("gate does NOT fire on the phrase embedded in an unrelated quoted argument", () => {
  const bodyCmd = 'gh pr create --body "Tested: node swarm.mjs run manifest.json passed locally"';
  const commitCmd = 'git commit -m "Fix: previously node swarm.mjs run bypassed the gate"';
  equal(gateDispatch({ command: bodyCmd, runInBackground: true, markerExists: false }).block, false, bodyCmd);
  equal(gateDispatch({ command: commitCmd, runInBackground: true, markerExists: false }).block, false, commitCmd);
});

// A real dispatch is still caught wherever it sits as the command word — at the
// start, or after a separator.
test("gate still fires when the engine path is the command word, at start or after a separator", () => {
  const cases = [
    "node C:/x/swarm.mjs run m.json",
    "cd repo && node ./swarm.mjs run m.json",
    "echo x; node swarm.mjs run m.json",
  ];
  for (const command of cases) {
    equal(gateDispatch({ command, runInBackground: true, markerExists: false }).block, true, command);
  }
});

// The path may be quoted, use either slash, or carry flags — the gate keys on the
// engine + subcommand, not on a literal string.
test("gate recognises the dispatch across quoting, slashes, and flags", () => {
  for (const command of [
    "node C:/p/swarm/scripts/swarm.mjs run p5-review --force",
    "node 'C:\\p\\swarm\\scripts\\swarm.mjs' run p5-review",
    'node "/c/p/swarm/scripts/swarm.mjs" run manifest.json --args \'{"base":"master"}\'',
  ]) {
    equal(gateDispatch({ command, runInBackground: true, markerExists: false }).block, true, command);
  }
});

// The operator's normal command is the PATH shim, not the raw node path — a gate
// that only knows `node … swarm.mjs run` is bypassed by every dispatch the shim makes.
test("gate fires on the PATH shim — `swarm run` is the normal dispatch command", () => {
  for (const command of [
    "swarm run manifest.json",
    "swarm.cmd run manifest.json",
    "swarm.ps1 run manifest.json",
    "cd C:/repo; swarm run m.json",
    "cd repo && swarm run m.json",
    "swarm run m.json --force",
    // path-qualified: the natural retry after `swarm: command not found`
    "C:/Users/me/.local/bin/swarm.cmd run m.json",
    "~/.local/bin/swarm run m.json",
    "\"C:\\tools\\swarm.cmd\" run m.json",
  ]) {
    equal(gateDispatch({ command, runInBackground: true, markerExists: false }).block, true, command);
  }
});

// The shim word must sit at command position — a mention of `swarm run` inside
// another command's argument is not a dispatch.
test("gate does NOT fire on `swarm run` text that is not the command word", () => {
  for (const command of [
    "swarm runs manifest.json",
    "swarm status",
    "grep 'swarm run' file",
    "echo swarm run",
    "myswarm run manifest.json",
    "/opt/myswarm run manifest.json",
  ]) {
    equal(gateDispatch({ command, runInBackground: true, markerExists: false }).block, false, command);
  }
});

// Fail open: a malformed payload must never wedge the session.
test("gate fails open on a missing or empty command", () => {
  equal(gateDispatch({ command: undefined, runInBackground: true, markerExists: false }).block, false);
  equal(gateDispatch({ command: "", runInBackground: true, markerExists: false }).block, false);
});

// A multi-line commit body can start a line with `swarm run:` — a line break is not a
// command position here, so that is not a dispatch.
test("gate does NOT fire on a commit body line that starts `swarm run:`", () => {
  const command = 'git commit -m "Fix the gate\n\nswarm run: refuse a results dir whose engine is alive"';
  const r = gateDispatch({ command, runInBackground: true, markerExists: false });
  equal(r.block, false, command);
});

// The marker writer — the other half of the contract. The payload shape is the one
// the working commit-skill marker uses: tool_name "Skill", skill at tool_input.skill.
// A plugin skill may arrive namespaced or bare, so accept both.
test("marker is written for the swarm skill, namespaced or bare", () => {
  equal(shouldAck({ tool_name: "Skill", tool_input: { skill: "swarm:swarm" } }), true);
  equal(shouldAck({ tool_name: "Skill", tool_input: { skill: "swarm" } }), true);
});

test("marker is NOT written for another skill or another tool", () => {
  equal(shouldAck({ tool_name: "Skill", tool_input: { skill: "commit" } }), false);
  equal(shouldAck({ tool_name: "Bash", tool_input: { command: "node swarm.mjs run x" } }), false);
  equal(shouldAck({}), false);
  equal(shouldAck({ tool_name: "Skill", tool_input: {} }), false);
});

// ackTargets is the marker-writing half of the three-marker contract: the swarm
// skill still arms the dispatch marker, and the two grouping skills each arm
// their own — namespaced or bare, same acceptance as the swarm skill.
test("ackTargets maps the six spellings to the right marker paths", () => {
  const sid = "sess-1";
  const base = { session_id: sid, tool_name: "Skill" };
  equal(ackTargets({ ...base, tool_input: { skill: "swarm:swarm" } })[0], markerPath(sid));
  equal(ackTargets({ ...base, tool_input: { skill: "swarm" } })[0], markerPath(sid));
  equal(ackTargets({ ...base, tool_input: { skill: "swarm:orchestrating-agents" } })[0], groupingMarkerPath(sid));
  equal(ackTargets({ ...base, tool_input: { skill: "orchestrating-agents" } })[0], groupingMarkerPath(sid));
  equal(ackTargets({ ...base, tool_input: { skill: "swarm:executing-swarms" } })[0], shapeMarkerPath(sid));
  equal(ackTargets({ ...base, tool_input: { skill: "executing-swarms" } })[0], shapeMarkerPath(sid));
});

test("ackTargets returns nothing for another skill, another tool, or a missing session", () => {
  const sid = "sess-1";
  equal(ackTargets({ session_id: sid, tool_name: "Skill", tool_input: { skill: "commit" } }).length, 0);
  equal(ackTargets({ session_id: sid, tool_name: "Bash", tool_input: { command: "node swarm.mjs run x" } }).length, 0);
  equal(ackTargets({}).length, 0);
  equal(ackTargets({ session_id: sid, tool_name: "Skill", tool_input: {} }).length, 0);
  equal(ackTargets({ tool_name: "Skill", tool_input: { skill: "swarm" } }).length, 0);
});

test("a token marker older than the stamp sweep age reads as spent, so a swept stamp cannot re-arm it", () => {
  const home = swarmTempDir("gate-expiry-");
  const marker = join(home, "swarm-marker");
  writeFileSync(marker, JSON.stringify({ token: "abc123abc123" }));
  const day = 24 * 60 * 60 * 1000;
  const minute = 60 * 1000;
  equal(readMarker(marker, home, Date.now() + day - minute).spent, false, "a refused confirm stays retryable for 24 h");
  equal(readMarker(marker, home, Date.now() + day + minute).spent, true, "past 24 h the marker is spent");
  rmSync(home, { recursive: true, force: true });
});

test("the recorded token is the last --confirm, unquoted — what the shell hands the engine", () => {
  const base = { runInBackground: true, markerExists: true, groupingMarkerExists: true, shapeMarkerExists: true };
  equal(gateDispatch({ ...base, command: `${RUN} --confirm "abc123"` }).recordToken, "abc123");
  equal(gateDispatch({ ...base, command: `${RUN} --confirm='abc123'` }).recordToken, "abc123");
  equal(gateDispatch({ ...base, command: 'node swarm.mjs run "x --confirm decoy.json" --confirm abc123' }).recordToken, "abc123");
});

