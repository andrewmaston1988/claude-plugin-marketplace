// run-merge-default.test.mjs — the automatic target when the remote cannot confirm it.
//
// `git ls-remote --symref origin HEAD` is the only authoritative answer for the remote's
// default branch. With an origin configured but silent, and no local origin/HEAD left to
// read, init.defaultBranch is a guess that can name a branch origin does not use — and a
// local tracking ref of that name passes the existence check. Refuse and ask for --target.
import "../../../tests/helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, match } from "node:assert/strict";
import { resolveTarget } from "./run-merge.mjs";

// The resolver's git seam. Only the questions a case cares about are answered.
function fakeGit(answers) {
  return (args) => answers[args[0]] ?? "";
}

test("resolveTarget: an origin that gives no answer and has no origin/HEAD refuses", () => {
  const { branch, error } = resolveTarget("noproj", "feat-x", "/nonexistent", undefined, {
    git: fakeGit({ remote: "origin" }),
  });

  equal(branch, null);
  match(error, /--target-branch/, "the refusal names the flag that resolves it");
});

// The false-positive guard: a repo with no origin at all has no remote default to
// confirm, and keeps the init.defaultBranch fallback.
test("resolveTarget: a repo with no origin remote keeps the init.defaultBranch fallback", () => {
  const { branch } = resolveTarget("noproj", "feat-x", "/nonexistent", undefined, {
    git: fakeGit({ config: "trunk" }),
  });

  equal(branch, "trunk");
});
