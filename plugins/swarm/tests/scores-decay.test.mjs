// Recency decay: a grade's weight halves every HALF_LIFE_DAYS, and the shrink runs
// on that aged evidence. Kept out of scores.test.mjs, which is over the size bar.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { aggregate, overall } from "../src/scores.mjs";
import { decayWeight, HALF_LIFE_DAYS } from "../src/scores-prior.mjs";
import { row } from "./helpers/score-fixtures.mjs";

const NOW = Date.parse("2026-12-01T00:00:00Z");
const DAY = 86_400_000;
const ago = (days) => new Date(NOW - days * DAY).toISOString();
const all = (g) => ({ adherence: g, handoff: g, truthfulness: g, depth: g });
// n rows for one model, every universal aspect graded g, all stamped `days` ago.
const graded = (model, g, n, days) => Array.from({ length: n }, (_, i) =>
  row({ model, leaf: `${model}-${i}`, resultsDir: `C:/runs/${model}`, ts: ago(days), grades: all(g) }));
// A low scorer keeps the prior (one vote per model) below the models compared,
// so the shrink pulls an aged high score DOWN — with two models alone the prior
// sits between them and a stale 9 never falls below it.
const field = () => graded("low", 6, 10, 0);
const rank = (rows) => overall(rows, { now: NOW }).cells.map((c) => c.model);

test("decay: equal grades and equal n — the fresh model ranks above the one graded 90 days ago", () => {
  // Named so a tie would sort the stale model first: only the decay can put fresh ahead.
  const order = rank([...field(), ...graded("a-stale", 9, 10, 90), ...graded("z-fresh", 9, 10, 0)]);
  assert.ok(order.indexOf("z-fresh") < order.indexOf("a-stale"), order.join(" > "));
});

test("decay: an old high scorer (9s, 90 days) ranks below a fresh steady model (8.5s, today)", () => {
  const order = rank([...field(), ...graded("old-nine", 9, 10, 90), ...graded("steady", 8.5, 10, 0)]);
  assert.ok(order.indexOf("steady") < order.indexOf("old-nine"), order.join(" > "));
});

test("decay (guard): equal-n cells all the same age keep the order of their means", () => {
  const order = rank([...field(), ...graded("a", 8, 10, 30), ...graded("b", 9, 10, 30), ...graded("c", 7, 10, 30)]);
  assert.deepEqual(order, ["b", "a", "c", "low"]);
});

test("decayWeight: halves per half-life; a future or unparseable ts weighs 1, never more", () => {
  assert.equal(decayWeight(ago(HALF_LIFE_DAYS), NOW), 0.5);
  assert.equal(decayWeight(ago(0), NOW), 1);
  assert.equal(decayWeight(new Date(NOW + 5 * DAY).toISOString(), NOW), 1);
  assert.equal(decayWeight("not a date", NOW), 1);
  assert.equal(decayWeight(undefined, NOW), 1);
});

test("decay: n, mean and provisional stay raw; weight and decayedMean carry the age; lastGraded is the newest graded ts", () => {
  const rows = [...graded("m", 6, 2, HALF_LIFE_DAYS), ...graded("m", 9, 2, 0).map((r, i) => ({ ...r, leaf: `new-${i}` }))];
  const cell = aggregate(rows, { aspect: "adherence", now: NOW }).aspects[0].cells[0];
  assert.equal(cell.n, 4);
  assert.equal(cell.mean, 7.5, "raw mean of 6,6,9,9");
  assert.equal(cell.provisional, true, "provisional reads raw n=4");
  assert.equal(cell.weight, 3, "two rows at weight 0.5 plus two at 1");
  assert.equal(cell.decayedMean, 8, "(0.5*6*2 + 9*2) / 3");
  assert.equal(cell.lastGraded, ago(0));
  assert.equal(overall(rows, { now: NOW }).cells[0].lastGraded, ago(0), "overall carries the newest across its universals");
});
