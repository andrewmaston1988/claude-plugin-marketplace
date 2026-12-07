import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, deepEqual, ok } from "node:assert/strict";
import { validateRow, aggregate, overall, frontier } from "../src/scores.mjs";
import { row, graded } from "./helpers/score-fixtures.mjs";

test("aggregate: the task filter counts only matching rows — a row with no task never matches", () => {
  const rows = [
    graded({ leaf: "a", task: "review" }),
    graded({ leaf: "b", task: "implementation" }),
    graded({ leaf: "c" }), // rows written before the field carry no task
  ];
  const report = aggregate(rows, { aspect: "depth", task: "review" });
  equal(report.aspects[0].cells[0].n, 1);
  deepEqual(aggregate(rows, { aspect: "depth", task: "nosuch" }).aspects[0].cells, []);
  equal(report.filters.task, "review");
  equal(aggregate(rows, { aspect: "depth" }).filters.task, undefined,
    "the filter is named only when asked for, as `provider` is");
});

test("aggregate: task beside domain — a taskless row in the right domain still never matches", () => {
  const rows = [
    graded({ leaf: "a", domain: "node", task: "review" }),
    graded({ leaf: "b", domain: "rust", task: "review" }),
    graded({ leaf: "c", domain: "node" }),
  ];
  const report = aggregate(rows, { aspect: "depth", domain: "node", task: "review" });
  equal(report.aspects[0].cells[0].n, 1);
  deepEqual(report.filters, { aspect: "depth", model: null, domain: "node", task: "review" });
});

test("overall and frontier take the task filter alongside domain", () => {
  const rows = [
    graded({ leaf: "a", model: "kimi-k2.7-code:cloud", task: "review" }),
    graded({ leaf: "b" }),
  ];
  const o = overall(rows, { task: "review" });
  equal(o.filters.task, "review");
  equal(o.cells.length, 1);
  equal(o.cells[0].n, 1);
  const v = frontier(rows, [
    { model: "kimi-k2.7-code:cloud", mult: 1.9 },
    { model: "glm-5.2:cloud", mult: 1.0 },
  ], { aspect: "depth", task: "review" });
  deepEqual(v.map((x) => x.model), ["kimi-k2.7-code:cloud"], "frontier ranks only the task's rows");
  deepEqual(overall(rows, { task: "review" }).universals, ["adherence", "handoff", "truthfulness", "depth"]);
});

test("validateRow: task is optional; an untouched placeholder or a filler word is refused", () => {
  const writable = { ...row(), provider: "claude" };
  deepEqual(validateRow(writable), [], "a row with no task at all passes");
  deepEqual(validateRow({ ...writable, task: "review" }), []);
  ok(validateRow({ ...writable, task: "<one lowercase token naming the kind of work>" })
    .some((e) => e.startsWith("task:") && e.includes("delete the field")));
  ok(validateRow({ ...writable, task: "code" }).some((e) => e.startsWith("task:")));
  ok(validateRow({ ...writable, task: "Review" }).some((e) => e.startsWith("task:")));
});
