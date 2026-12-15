import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, deepEqual } from "node:assert/strict";
import { rmSync, writeFileSync, readFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { runValidated } from "./helpers/cli.mjs";
import { tmp } from "./helpers/cli-fixture.mjs";
import { loadCorpus } from "../src/estimate.mjs";
import { workTokens } from "../src/stream.mjs";

// A composed manifest's leaves are what actually dispatch, so the plan-time
// input-size stamp has to reach the spliced child tasks (and their summary rows),
// not just the parent's top-level nodes.
test("run: a composed manifest's statically sized child leaves carry inputBytes on their summary rows", async () => {
  const dir = tmp();
  try {
    writeFileSync(join(dir, "child.json"), JSON.stringify({
      tasks: [
        { id: "scan", prompt: "look at the source", provider: "claude", model: "claude-haiku-4-5-20251001" },
        { id: "grep", prompt: "grep the tree", provider: "claude", model: "claude-haiku-4-5-20251001" },
        { id: "sum", prompt: "compress {{result:scan}}", provider: "claude", model: "claude-haiku-4-5-20251001", after: ["scan"] },
      ],
    }));
    const manifest = join(dir, "parent.json");
    writeFileSync(manifest, JSON.stringify({
      resultsDir: "out",
      tasks: [{ id: "audit", manifest: "child.json" }],
    }));
    const r = await runValidated(["run", manifest], { inProcess: true, cwd: dir, quotaPreflight: false,
      env: { SWARM_HOME: join(dir, "home"), SWARM_SHIM_OUTPUT: "done" } });
    equal(r.status, 0, `stderr: ${r.stderr}\nstdout: ${r.stdout}`);

    const summary = JSON.parse(readFileSync(join(dir, "out", "summary.json"), "utf8"));
    const row = (id) => summary.tasks.find((t) => t.id === id);
    for (const [id, prompt] of [["audit~scan", "look at the source"], ["audit~grep", "grep the tree"]]) {
      equal(row(id)?.inputBytes, Buffer.byteLength(prompt), `${id} must carry the plan-time stamp through expansion`);
    }
    // Its prompt grows at dispatch from the dependency's result — never stamped.
    equal("inputBytes" in row("audit~sum"), false, "a runtime-expanded child prompt carries no plan-time size");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Replaces the hand-stamped scheduler test: only the real confirmed run proves
// cmd-run's stamping is what feeds the ratio corpus. A top-level leaf and a
// composed child leaf must both land a summary row, and both must teach a ratio.
test("run: a confirmed composed run's summary rows carry inputBytes and contribute ratio samples", async () => {
  const dir = tmp();
  try {
    const home = join(dir, "home");
    mkdirSync(home, { recursive: true });
    writeFileSync(join(dir, "child.json"), JSON.stringify({
      tasks: [{ id: "scan", prompt: "child leaf", provider: "claude", model: "claude-haiku-4-5-20251001" }],
    }));
    const manifest = join(dir, "plan.json");
    writeFileSync(manifest, JSON.stringify({
      resultsDir: "out",
      tasks: [
        { id: "top", prompt: "top leaf", provider: "claude", model: "claude-haiku-4-5-20251001" },
        { id: "audit", manifest: "child.json" },
      ],
    }));
    const r = await runValidated(["run", manifest], { inProcess: true, cwd: dir, quotaPreflight: false,
      env: { SWARM_HOME: home, SWARM_SHIM_OUTPUT: "done", SWARM_SHIM_STREAM: "1" } });
    equal(r.status, 0, `stderr: ${r.stderr}\nstdout: ${r.stdout}`);

    const summary = JSON.parse(readFileSync(join(dir, "out", "summary.json"), "utf8"));
    const row = (id) => summary.tasks.find((t) => t.id === id);
    equal(row("top").inputBytes, Buffer.byteLength("top leaf"), "the confirmed entry point stamps a top-level leaf");
    equal(row("audit~scan").inputBytes, Buffer.byteLength("child leaf"), "the stamp survives child expansion");

    // Feed that summary through the corpus loader at the layout it reads.
    const runDir = join(home, "runs", "proj", "run-1");
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, "summary.json"), JSON.stringify(summary));
    const corpus = loadCorpus(join(home, "runs"));
    const samples = [...corpus.ratio.values()].flat();
    deepEqual(
      samples,
      [workTokens(row("top").tokens) / row("top").inputBytes, workTokens(row("audit~scan").tokens) / row("audit~scan").inputBytes],
      "both the top-level and composed leaf teach a per-byte ratio sample",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
