import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createModelDispatcher } from "../scripts/serve-model.mjs";
import { rateCardStorePath } from "../src/rate-card.mjs";

test("serve: Cost refreshes prices once with its home-bound path while a refresh is in flight", async () => {
  const home = mkdtempSync(join(tmpdir(), "swarm-cost-refresh-"));
  mkdirSync(join(home, "runs"), { recursive: true });
  const calls = [];
  let finishRefresh;
  const refreshPending = new Promise((resolve) => { finishRefresh = resolve; });
  const dispatch = createModelDispatcher({
    home,
    cfg: { quietWarnSecs: 60, grading: { enabled: false }, dashboard: { port: 0, bind: "127.0.0.1", token: null } },
    log: () => {},
    _modelRoster: () => ({ models: [], errors: {} }),
    _refreshRoster: () => Promise.resolve(),
    _refreshPrices: (options) => { calls.push(options); return refreshPending; },
  });
  try {
    await dispatch("cost_view", { grading: false });
    await dispatch("cost_view", { grading: false });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].path, rateCardStorePath({ ...process.env, SWARM_HOME: home }));
    assert.deepEqual(calls[0].rosterIds, {});
    assert.equal(calls[0].out, calls[0].err);
    assert.equal(typeof calls[0].out, "function");
  } finally {
    finishRefresh();
    rmSync(home, { recursive: true, force: true });
  }
});

test("serve: Cost fires a roster refresh once while one is in flight, bound to its home", async () => {
  const home = mkdtempSync(join(tmpdir(), "swarm-roster-refresh-"));
  mkdirSync(join(home, "runs"), { recursive: true });
  const calls = [];
  let finishRefresh;
  const refreshPending = new Promise((resolve) => { finishRefresh = resolve; });
  const cfg = { quietWarnSecs: 60, grading: { enabled: false }, dashboard: { port: 0, bind: "127.0.0.1", token: null } };
  const dispatch = createModelDispatcher({
    home,
    cfg,
    log: () => {},
    _modelRoster: () => ({ models: [], errors: {} }),
    _refreshRoster: (options) => { calls.push(options); return refreshPending; },
    _refreshPrices: () => Promise.resolve(),
  });
  try {
    await dispatch("cost_view", { grading: false });
    await dispatch("cost_view", { grading: false });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(calls.length, 1, "a second request must not stack a second refresh");
    assert.equal(calls[0].env.SWARM_HOME, home, "the refresh must be bound to this dashboard's home");
    assert.equal(calls[0].config, cfg);
    assert.equal(typeof calls[0].registry.list, "function");
  } finally {
    finishRefresh();
    rmSync(home, { recursive: true, force: true });
  }
});
