// `swarm scores backfill-realmodel --dry-run` is a preview: it reports every row it
// would drop and exits 0 without asking for write authorization. The --allow-drops
// opt-in belongs to the write path only.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, match, ok } from "node:assert/strict";
import { rmSync, readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runCliInProcess } from "./helpers/cli.mjs";
import { row, tmp } from "./helpers/score-fixtures.mjs";

const lines = (rows) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";

test("scores backfill-realmodel --dry-run reports every proposed drop and writes nothing", async () => {
  const dir = tmp();
  try {
    const home = join(dir, "home");
    const store = join(home, "model-scores.jsonl");
    mkdirSync(home, { recursive: true });
    // Alias rows whose run dirs are gone: the backfill would drop both.
    const before = lines([
      row({ model: "opus", resultsDir: join(dir, "gone-1"), leaf: "lost" }),
      row({ model: "sonnet", resultsDir: join(dir, "gone-2"), leaf: "also-lost" }),
    ]);
    writeFileSync(store, before);

    const r = await runCliInProcess(["scores", "backfill-realmodel", "--dry-run"], { cwd: dir, env: { SWARM_HOME: home } });
    equal(r.status, 0, `a preview must not refuse: ${r.stdout}${r.stderr}`);
    match(r.stdout, /dropped: opus lost/);
    match(r.stdout, /dropped: sonnet also-lost/);
    match(r.stdout, /2 dropped — dry run, nothing written/);
    ok(!/--allow-drops/.test(r.stderr), `a preview must not ask for the write opt-in: ${r.stderr}`);
    ok(!/refusing to write/.test(r.stderr), r.stderr);
    equal(readFileSync(store, "utf8"), before, "a preview writes nothing");

    // The opt-in still gates the write path: no flag refuses, --allow-drops drops.
    const refused = await runCliInProcess(["scores", "backfill-realmodel"], { cwd: dir, env: { SWARM_HOME: home } });
    equal(refused.status, 1, `a write that would drop rows must refuse: ${refused.stdout}${refused.stderr}`);
    match(refused.stderr, /--allow-drops/);
    equal(readFileSync(store, "utf8"), before, "a refused write leaves the store byte-identical");

    const written = await runCliInProcess(["scores", "backfill-realmodel", "--allow-drops"], { cwd: dir, env: { SWARM_HOME: home } });
    equal(written.status, 0, written.stderr);
    equal(readFileSync(store, "utf8"), "", "the opt-in is what drops the unreadable rows");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
