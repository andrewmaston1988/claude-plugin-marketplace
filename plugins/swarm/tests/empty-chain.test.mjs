// The one cleanup walk both entry points use after a refused claim: rmdir only, bounded
// by a stop point and a containment root so nothing operator-owned is removed.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, ok } from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { rmdirEmptyChain } from "../src/empty-chain.mjs";

const tmp = () => mkdtempSync(join(tmpdir(), "empty-chain-"));

test("removes the run dir and its empty ancestors, never the stop point", () => {
  const home = tmp();
  try {
    const dir = join(home, "runs", "R", "X");
    mkdirSync(dir, { recursive: true });
    equal(rmdirEmptyChain(dir, { stopAt: join(home, "runs"), within: home }), 2);
    ok(!existsSync(dir));
    ok(!existsSync(join(home, "runs", "R")), "the emptied project goes too");
    ok(existsSync(join(home, "runs")), "the stop point survives");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("a non-empty ancestor stops the walk and keeps everything at and above it", () => {
  const home = tmp();
  try {
    const dir = join(home, "output", "R", "X");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(home, "output", "R", "keep.txt"), "x");
    equal(rmdirEmptyChain(dir, { stopAt: home, within: home }), 1);
    ok(!existsSync(dir));
    ok(existsSync(join(home, "output", "R", "keep.txt")), "a populated ancestor is never removed");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("a run dir outside the containment root is not removed at all", () => {
  const home = tmp();
  const elsewhere = tmp();
  try {
    // An explicit manifest resultsDir may live outside the home; only the empty ancestors
    // the claim created inside a root are ours. An operator-created dir elsewhere is not.
    const dir = join(elsewhere, "run", "dir");
    mkdirSync(dir, { recursive: true });
    equal(rmdirEmptyChain(dir, { stopAt: join(elsewhere, "run"), within: home }), 0);
    ok(existsSync(dir), "the directory outside the home survives");
    ok(existsSync(join(elsewhere, "run")), "no ancestor outside the home is touched");
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(elsewhere, { recursive: true, force: true });
  }
});

test("only removes the directories the claim created, never an operator's empty parent", () => {
  const home = tmp();
  try {
    const project = join(home, "output", "R");
    const dir = join(project, "X");
    mkdirSync(dir, { recursive: true });
    equal(rmdirEmptyChain(dir, { stopAt: home, within: home, only: [dir] }), 1);
    ok(!existsSync(dir), "the chain the claim created is removed");
    ok(existsSync(project), "a pre-existing empty parent is not the claim's to remove");
    equal(rmdirEmptyChain(join(project, "Y"), { stopAt: home, within: home, only: [dir] }), 0);
    ok(existsSync(project), "a dir outside the created set is untouched");
  } finally { rmSync(home, { recursive: true, force: true }); }
});
