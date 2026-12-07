// In WSL mode a task's paths sit under a snapshot cut fresh on every dispatch
// (~/.swarm-service/snapshots/<id>/<n>-<repo>), so a raw key drifts on each resume and
// finished leaves re-run as "definition changed".
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, notEqual, ok } from "node:assert/strict";
import { createHash } from "node:crypto";
import { reusable, sameDefinition, taskKey } from "../src/task-key.mjs";

const snap = (id, repo = "0-file-synchrony") => `/home/ubuntu/.swarm-service/snapshots/${id}/${repo}`;
const leaf = (cwd, extra = {}) => ({ id: "find-plan", prompt: "walk the plan", model: "sonnet", cwd, ...extra });
// The key as it was hashed before snapshot ids were masked: the keyed fields raw, in
// KEY_FIELDS order.
const rawKey = (task) => createHash("sha256")
  .update(JSON.stringify({ prompt: task.prompt, model: task.model, cwd: task.cwd }))
  .digest("hex").slice(0, 16);

test("the same task under two snapshot ids has one key", () => {
  equal(taskKey(leaf(snap("9b5391d8"))), taskKey(leaf(snap("1f2e3d4c"))));
});

test("a snapshot path inside the prompt or mustRead does not drift the key", () => {
  const at = (id) => leaf(snap(id), { prompt: `read ${snap(id)}/plan.md`, mustRead: [`${snap(id)}/plan.md`] });
  equal(taskKey(at("9b5391d8")), taskKey(at("1f2e3d4c")));
});

test("a prior that records only cwd is still matched under its old id", () => {
  const before = leaf(snap("9b5391d8"));
  ok(sameDefinition({ ok: true, key: rawKey(before), cwd: snap("9b5391d8") }, leaf(snap("1f2e3d4c"))));
});

test("two repos under one snapshot still key apart", () => {
  notEqual(taskKey(leaf(snap("9b5391d8", "0-a"))), taskKey(leaf(snap("9b5391d8", "1-b"))));
});

test("a key with no snapshot path is unchanged", () => {
  const task = leaf("C:/code/file-synchrony");
  equal(taskKey(task), rawKey(task));
});

test("a result keyed under an old snapshot id is reused after a new dispatch", () => {
  const before = leaf(snap("9b5391d8"));
  const prior = { ok: true, key: rawKey(before), originalCwd: snap("9b5391d8") };
  const now = leaf(snap("1f2e3d4c"));
  ok(sameDefinition(prior, now));
  ok(reusable(prior, now));
});

test("an old-id result whose task really changed is not reused", () => {
  const prior = { ok: true, key: rawKey(leaf(snap("9b5391d8"))), originalCwd: snap("9b5391d8") };
  const now = leaf(snap("1f2e3d4c"), { prompt: "walk the plan again" });
  equal(sameDefinition(prior, now), false);
  equal(reusable(prior, now), false);
});
