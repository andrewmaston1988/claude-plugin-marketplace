import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, match, ok } from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { lockRefusal } from "../src/engine-lock.mjs";
import { spawnEngine } from "../src/wsl/exec.mjs";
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
  equal(lines.some((message) => message.git), false);
  equal(refOf(f.logical, `swarm/${runScopeKey(f.resultsDir)}/leaf`), null);
});

test("an ask refused for a live engine pushes nothing and leaves wsl.json unchanged", async () => {
  const { f, leaf, stub } = await askFixture("");
  const refusal = lockRefusal(f.resultsDir, 4242, "asking");
  const refusing = stub + `console.error(${JSON.stringify(`swarm: ${refusal}`)}); process.exit(1);`;
  const before = readFileSync(join(f.resultsDir, "wsl.json"), "utf8");

  const { code, lines } = await call(f, { cmd: "ask", argv: [f.requesterDir, "leaf", "why?"], stub: refusing });

  equal(code, 1);
  match(text(lines, "err").join("\n"), /already has a live engine/);
  equal(refOf(f.logical, leaf), null);
  equal(lines.some((message) => message.git), false);
  equal(readFileSync(join(f.resultsDir, "wsl.json"), "utf8"), before);
});

test("an ask refused for a live engine on another host pushes nothing and leaves wsl.json unchanged", async () => {
  const { f, leaf, stub } = await askFixture("");
  const refusal = lockRefusal(f.resultsDir, 4242, "asking").replace("(pid 4242", "(pid 4242 on win32:HOST");
  const refusing = stub + `console.error(${JSON.stringify(`swarm: ${refusal}`)}); process.exit(1);`;
  const before = readFileSync(join(f.resultsDir, "wsl.json"), "utf8");

  const { code, lines } = await call(f, { cmd: "ask", argv: [f.requesterDir, "leaf", "why?"], stub: refusing });

  equal(code, 1);
  match(text(lines, "err").join("\n"), /already has a live engine \(pid 4242 on win32:HOST\)/);
  equal(refOf(f.logical, leaf), null);
  equal(lines.some((message) => message.git), false);
  equal(readFileSync(join(f.resultsDir, "wsl.json"), "utf8"), before);
});

test("a run refused for a live engine leaves wsl.json and the earlier snapshots untouched", async () => {
  const f = fixture();
  const first = await call(f, { cmd: "run", argv: ["m.json"], stub: `console.log("resultsDir: " + ${JSON.stringify(f.resultsDir)});` });
  equal(first.code, 0, JSON.stringify(first.lines));
  const before = readFileSync(join(f.resultsDir, "wsl.json"), "utf8");
  const earlier = JSON.parse(before).pathMap[0].snapshot;
  const refusal = lockRefusal(f.resultsDir, 4242, "re-running");
  const refusing = `
    console.error(${JSON.stringify(`swarm: ${refusal}`)});
    process.exit(1);
  `;

  let created;
  const { code, lines } = await call(f, {
    cmd: "run", argv: ["m.json"], stub: refusing,
    seams: { spawnEngine: (spec, onLine) => { created = spec.cwd; return spawnEngine(spec, onLine); } },
  });

  equal(code, 1);
  match(text(lines, "err").join("\n"), /already has a live engine/);
  equal(readFileSync(join(f.resultsDir, "wsl.json"), "utf8"), before);
  ok(existsSync(earlier), "the earlier snapshot was removed");
  ok(created !== earlier && !existsSync(created), "the refused run's snapshot was left behind");
});

test("a finished run whose wsl.json is unreadable keeps its snapshot", async () => {
  const f = fixture();
  mkdirSync(f.resultsDir, { recursive: true });
  writeFileSync(join(f.resultsDir, "wsl.json"), "{not json");

  let snapshot;
  const { code, lines } = await call(f, {
    cmd: "run", argv: ["m.json"], stub: `console.log("resultsDir: " + ${JSON.stringify(f.resultsDir)});`,
    seams: { spawnEngine: (spec, onLine) => { snapshot = spec.cwd; return spawnEngine(spec, onLine); } },
  });

  equal(code, 1);
  match(text(lines, "err").join("\n"), /unreadable/);
  ok(existsSync(snapshot), "the finished run's snapshot was dropped");
});

test("an ask that fails for another reason still announces its Git branches", async () => {
  const { f, leaf, stub } = await askFixture("");
  const failing = stub + 'console.error("swarm: ask failed: model unavailable"); process.exit(1);';

  const { code, lines } = await call(f, { cmd: "ask", argv: [f.requesterDir, "leaf", "why?"], stub: failing });

  equal(code, 1);
  ok(refOf(f.clonePath, leaf), JSON.stringify(lines));
  equal(refOf(f.logical, leaf), null);
  ok(lines.some((message) => message.git));
});
