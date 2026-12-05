import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, match, ok } from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { lockRefusal } from "../src/engine-lock.mjs";
import { readWslRecord } from "../src/wsl/push-back.mjs";
import { runScopeKey } from "../src/worktree.mjs";
import { askFixture, call, fixture, refOf, text } from "./helpers/wsl-exec-fixture.mjs";

test("second run of a locked run dir passes the refusal through and pushes nothing", async () => {
  const f = fixture();
  const stub = `
    console.error("swarm: run dir is locked by pid 4242 — wait for it or swarm stop it");
    process.exit(1);
  `;

  const { code, lines } = await call(f, { cmd: "run", argv: ["m.json"], stub });

  equal(code, 1);
  match(text(lines, "err").join("\n"), /locked by pid 4242/);
  deepEqual(readWslRecord(f.resultsDir)?.pushed ?? {}, {});
  equal(refOf(f.logical, `swarm/${runScopeKey(f.resultsDir)}/leaf`), null);
});

test("an ask refused for a live engine pushes nothing and leaves wsl.json unchanged", async () => {
  const { f, leaf, stub } = await askFixture("");
  const refusal = lockRefusal(f.resultsDir, 4242, "asking");
  const refusing = stub + `console.error(${JSON.stringify(`swarm: ${refusal}`)}); process.exit(1);`;
  const before = readFileSync(join(f.resultsDir, "wsl.json"), "utf8");

  const { code, lines } = await call(f, { cmd: "ask", argv: [f.resultsDir, "leaf", "why?"], stub: refusing });

  equal(code, 1);
  match(text(lines, "err").join("\n"), /already has a live engine/);
  equal(refOf(f.logical, leaf), null);
  equal(text(lines, "out").filter((l) => l.includes("pushed")).length, 0);
  equal(readFileSync(join(f.resultsDir, "wsl.json"), "utf8"), before);
});

test("an ask refused for a live engine on another host pushes nothing and leaves wsl.json unchanged", async () => {
  const { f, leaf, stub } = await askFixture("");
  const refusal = lockRefusal(f.resultsDir, 4242, "asking").replace("(pid 4242", "(pid 4242 on win32:HOST");
  const refusing = stub + `console.error(${JSON.stringify(`swarm: ${refusal}`)}); process.exit(1);`;
  const before = readFileSync(join(f.resultsDir, "wsl.json"), "utf8");

  const { code, lines } = await call(f, { cmd: "ask", argv: [f.resultsDir, "leaf", "why?"], stub: refusing });

  equal(code, 1);
  match(text(lines, "err").join("\n"), /already has a live engine \(pid 4242 on win32:HOST\)/);
  equal(refOf(f.logical, leaf), null);
  equal(text(lines, "out").filter((l) => l.includes("pushed")).length, 0);
  equal(readFileSync(join(f.resultsDir, "wsl.json"), "utf8"), before);
});

test("a run refused for a live engine leaves wsl.json and the earlier snapshots untouched", async () => {
  const f = fixture();
  f.repos = [{ ...f.repos[0], snapshot: { diff: "", untracked: [] } }];
  const first = await call(f, { cmd: "run", argv: ["m.json"], stub: `console.log("resultsDir: " + ${JSON.stringify(f.resultsDir)});` });
  equal(first.code, 0, JSON.stringify(first.lines));
  const before = readFileSync(join(f.resultsDir, "wsl.json"), "utf8");
  const earlier = JSON.parse(before).pathMap[0].snapshot;
  const refusal = lockRefusal(f.resultsDir, 4242, "re-running");
  const refusing = `
    console.log("snapshot: " + JSON.parse(process.env.SWARM_PATH_MAP).entries[0].snapshot);
    console.error(${JSON.stringify(`swarm: ${refusal}`)});
    process.exit(1);
  `;

  const { code, lines } = await call(f, { cmd: "run", argv: ["m.json"], stub: refusing });

  equal(code, 1);
  match(text(lines, "err").join("\n"), /already has a live engine/);
  equal(readFileSync(join(f.resultsDir, "wsl.json"), "utf8"), before);
  ok(existsSync(earlier), "the earlier snapshot was removed");
  const created = text(lines, "out").find((l) => l.startsWith("snapshot: ")).slice("snapshot: ".length);
  ok(created !== earlier && !existsSync(created), "the refused run's snapshot was left behind");
});

test("an ask that fails for another reason still pushes its commits back", async () => {
  const { f, leaf, stub } = await askFixture("");
  const failing = stub + 'console.error("swarm: ask failed: model unavailable"); process.exit(1);';

  const { code, lines } = await call(f, { cmd: "ask", argv: [f.resultsDir, "leaf", "why?"], stub: failing });

  equal(code, 1);
  ok(refOf(f.logical, leaf), JSON.stringify(lines));
  ok(text(lines, "out").some((l) => l.includes(`pushed ${leaf}`)));
});
