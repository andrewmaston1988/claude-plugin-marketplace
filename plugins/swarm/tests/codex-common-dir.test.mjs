import "./helpers/isolate-home.mjs"; import { test } from "node:test";
import { deepEqual, equal, ok } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildCodexInvocation } from "../src/codex.mjs";
import { normalizeForCompare } from "../src/roots.mjs";

const git = (args, cwd) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
  equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};
const addDirsOf = (argv) => argv.flatMap((a, i) => (argv[i - 1] === "--add-dir" ? [a] : []));

// A linked worktree's commits land in the main checkout's .git (the common dir), which is
// outside the leaf's cwd — without it Codex's workspace-write sandbox refuses `git commit`.
function linkedWorktree() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "swarm-codex-common-")));
  const repo = join(dir, "repo");
  git(["init", "-q", repo], dir);
  writeFileSync(join(repo, "a.txt"), "a\n");
  git(["-c", "user.email=t@t", "-c", "user.name=t", "add", "a.txt"], repo);
  git(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"], repo);
  const tree = join(dir, "tree");
  git(["worktree", "add", "-q", "--detach", tree], repo);
  return { dir, repo, tree };
}

test("Codex: a writer in a linked worktree gets the repo's git common dir as --add-dir", () => {
  const { dir, repo, tree } = linkedWorktree();
  try {
    const inv = buildCodexInvocation({ model: "gpt-5-codex", allowedTools: "Read,Edit,Bash", cwd: tree }, "go", {});
    const dirs = addDirsOf(inv.argv).map(normalizeForCompare);
    ok(dirs.includes(normalizeForCompare(join(repo, ".git"))), inv.argv.join(" "));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("Codex: a read-only leaf, a main-checkout writer and a non-repo writer get no common-dir --add-dir", () => {
  const { dir, repo, tree } = linkedWorktree();
  try {
    const main = buildCodexInvocation({ model: "gpt-5-codex", allowedTools: "Read,Edit", cwd: repo }, "go", {});
    deepEqual(addDirsOf(main.argv), []);
    const reader = buildCodexInvocation({ model: "gpt-5-codex", allowedTools: "Read,Grep", cwd: tree }, "go", {});
    deepEqual(addDirsOf(reader.argv), []);
    const plain = join(dir, "plain");
    spawnSync(process.execPath, ["-e", `require("fs").mkdirSync(${JSON.stringify(plain)})`]);
    const writer = buildCodexInvocation({ model: "gpt-5-codex", allowedTools: "Read,Edit", cwd: plain }, "go", {});
    deepEqual(addDirsOf(writer.argv), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
