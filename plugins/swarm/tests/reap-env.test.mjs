import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, deepEqual, ok } from "node:assert/strict";
import { reapLeaves } from "../src/reap.mjs";
import { readLeafEnvs, parseEnvReads } from "../src/process-listing.mjs";
import { winHarness, winOpts } from "./helpers/win-reap.mjs";

// Rule (d): a process whose environment carries SWARM_LEAF=1 and the leaf's own CORRELATION_ID
// is the leaf's, chain or no chain. One whose environment cannot be read is skipped.
const CORR = "swarm:run-1:a";
const leaf = (extra = {}) => ({ id: "a", pid: 100, startedMs: 1000, settledMs: 5000, corr: CORR, ...extra });
const mine = { leaf: "1", corr: CORR };

test("a process carrying the leaf's marker is killed with no chain and no sample", () => {
  const h = winHarness([[300, 200, 1500]], { envs: { 300: mine } });
  const r = reapLeaves([leaf()], winOpts(h));
  deepEqual(h.killed, [300]);
  deepEqual(r.killed.map((k) => k.pid), [300]);
  equal(r.failure, null);
});

test("a marker orphan whose live children carry nothing is swept with them, deepest first", () => {
  const h = winHarness([[300, 200, 1500], [310, 300, 1600]], { envs: { 300: mine } });
  reapLeaves([leaf()], winOpts(h));
  deepEqual(h.killed, [310, 300]);
});

test("an orphan with no marker, another leaf's, another run's, or no SWARM_LEAF is not killed", () => {
  const h = winHarness([[300, 200, 1500], [301, 1, 1500], [302, 1, 1500], [303, 1, 1500], [304, 1, 1500]], {
    envs: {
      300: {},
      301: { leaf: "1", corr: "swarm:run-1:b" },
      302: { leaf: "1", corr: "swarm:run-2:a" },
      303: { corr: CORR },
      304: { leaf: "0", corr: CORR },
    },
  });
  reapLeaves([leaf()], winOpts(h));
  deepEqual(h.killed, []);
});

test("a process whose environment cannot be read is skipped, never killed on a guess", () => {
  const h = winHarness([[300, 200, 1500]], { envs: {} });
  reapLeaves([leaf()], winOpts(h));
  deepEqual(h.killed, []);
  equal(h.envCalls.length, 1, "it was asked about");
});

test("the environment is read only for processes created at or after startedMs and inside the window", () => {
  const h = winHarness([[300, 1, 999], [301, 1, 1000], [302, 1, 5000], [303, 1, 5001], [304, 1, 2000]], { envs: { 301: mine, 302: mine, 303: mine, 300: mine } });
  reapLeaves([leaf()], winOpts(h));
  deepEqual(h.envCalls.map((p) => [...p].sort()), [[301, 302, 304]]);
  deepEqual(h.killed.sort(), [301, 302]);
});

test("an inherited (shared) CORRELATION_ID kills nothing outside the leaf's window", () => {
  const shared = "pipeline-77";
  const h = winHarness([[300, 1, 6000], [301, 1, 1500]], { envs: { 300: { leaf: "1", corr: shared }, 301: { leaf: "1", corr: shared } } });
  reapLeaves([leaf({ corr: shared })], winOpts(h));
  deepEqual(h.killed, [301], "300 was born after the leaf settled");
});

test("a process the chain already keeps is not read", () => {
  const h = winHarness([[100, 1, 1200], [500, 100, 1500], [300, 1, 1500]], { envs: { 300: mine } });
  reapLeaves([leaf()], winOpts(h));
  deepEqual(h.envCalls, [[300]]);
  deepEqual(h.killed.sort(), [100, 300, 500]);
});

test("a record with no CORRELATION_ID (a run from before the marker) reads no environment", () => {
  const h = winHarness([[300, 1, 1500]], { envs: { 300: mine } });
  reapLeaves([leaf({ corr: undefined })], winOpts(h));
  equal(h.envCalls.length, 0);
  deepEqual(h.killed, []);
});

test("three records make one environment read", () => {
  const h = winHarness([[300, 1, 1500], [301, 1, 1500], [302, 1, 1500]], { envs: { 300: mine, 301: { leaf: "1", corr: "swarm:run-1:b" }, 302: { leaf: "1", corr: "swarm:run-1:c" } } });
  reapLeaves([leaf(), leaf({ id: "b", pid: 101, corr: "swarm:run-1:b" }), leaf({ id: "c", pid: 102, corr: "swarm:run-1:c" })], winOpts(h));
  equal(h.envCalls.length, 1);
  equal(h.listings().length, 1);
  deepEqual(h.killed.sort(), [300, 301, 302]);
});

test("a protected process carrying the marker is not killed", () => {
  const h = winHarness([[300, 1, 1500]], { envs: { 300: mine } });
  reapLeaves([leaf()], winOpts(h, { protect: [300] }));
  deepEqual(h.killed, []);
});

test("an environment reader that fails leaves the lineage rules to run and the reap succeeds", () => {
  const h = winHarness([[100, 1, 1200], [300, 200, 1500]], { envFails: true });
  const r = reapLeaves([leaf()], winOpts(h));
  deepEqual(h.killed, [100]);
  equal(r.failure, null);
});

test("readLeafEnvs parses the reader's lines and marks the unreadable", () => {
  const spawnSync = () => ({ status: 0, stdout: "300\t1\tswarm:r:a\r\n301\tERR\r\n302\t-\t-\r\n" });
  const r = readLeafEnvs([300, 301, 302], spawnSync);
  deepEqual([...r.envs.entries()], [[300, { leaf: "1", corr: "swarm:r:a" }], [301, null], [302, { leaf: "-", corr: "-" }]]);
});

test("readLeafEnvs passes the pids in the environment, never on the command line, and reports an error", () => {
  let seen;
  const spawnSync = (cmd, args, opts) => { seen = { cmd, args, opts }; return { status: 1 }; };
  const r = readLeafEnvs([7, 8], spawnSync);
  equal(seen.opts.env.SWARM_REAP_PIDS, "7,8");
  ok(!seen.args.join(" ").includes("7,8"));
  ok(r.error, "a reader that exits non-zero for every shell is an error");
});

test("parseEnvReads ignores noise lines", () => {
  equal(parseEnvReads("hello\n12 x\n").size, 0);
});

// A nested swarm (a run inside a leaf, a test suite under a leaf) shares one inherited
// CORRELATION_ID with everything around it, `swarm stop` included. A marked process whose
// live parents lead to something older than the leaf was started by a stranger.
test("a marked process whose live parent predates the leaf is a stranger's: not read, not killed", () => {
  const h = winHarness([[50, 1, 200], [300, 50, 1500]], { envs: { 300: mine } });
  reapLeaves([leaf()], winOpts(h));
  deepEqual(h.killed, []);
  equal(h.envCalls.length, 0);
});

test("the stranger test follows live parents upward, not just the first", () => {
  const h = winHarness([[50, 1, 200], [310, 50, 1400], [311, 310, 1500]], { envs: { 310: mine, 311: mine } });
  reapLeaves([leaf()], winOpts(h));
  deepEqual(h.killed, []);
});

test("a marked process under a younger live parent and then a dead one is the leaf's", () => {
  const h = winHarness([[310, 200, 1400], [311, 310, 1500]], { envs: { 310: mine, 311: mine } });
  reapLeaves([leaf()], winOpts(h));
  deepEqual(h.killed, [311, 310]);
});

test("a parent pid reused by a younger process is a broken link, not a stranger", () => {
  const h = winHarness([[50, 1, 9000], [300, 50, 1500]], { envs: { 300: mine } });
  reapLeaves([leaf()], winOpts(h));
  deepEqual(h.killed, [300]);
});
