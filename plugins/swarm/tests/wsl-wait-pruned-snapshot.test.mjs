import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, match, ok } from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { hostId } from "../src/wsl/paths.mjs";
import { SERVICE_DIR } from "../src/wsl/request-repos.mjs";
import { readWslRecord, writeWslRecord } from "../src/wsl-record.mjs";
import { runScopeKey } from "../src/worktree.mjs";
import { EXIT_CLEAN, EXIT_FAILED } from "../src/wait.mjs";
import { askFixture, call, fixture, text } from "./helpers/wsl-exec-fixture.mjs";

test("a forwarded wait ignores a snapshot a concurrent prune already removed", async () => {
  const { f } = await askFixture("");
  const pruned = join(homedir(), SERVICE_DIR, "snapshots", "pruned-" + randomUUID().slice(0, 8));
  const rec = readWslRecord(f.resultsDir);
  writeWslRecord(f.resultsDir, {
    ...rec,
    pathMap: rec.pathMap.map((entry) => ({ ...entry, snapshot: pruned })),
  });

  const { code, lines } = await call(f, {
    cmd: "wait", argv: [f.requesterDir], stub: 'console.log("settled");', pushed: false,
  });

  equal(code, EXIT_CLEAN, JSON.stringify(lines));
  ok(text(lines, "out").includes("settled"), JSON.stringify(lines));
  deepEqual(lines.find((message) => message.git)?.git, {
    logical: f.logical, name: basename(f.clonePath), prefix: "swarm/" + runScopeKey(f.resultsDir) + "/",
  });
});

test("a forwarded wait refuses a record whose physical clone is outside cloneRoot", async () => {
  const f = fixture();
  const outside = join(f.base, "outside-clone");
  mkdirSync(outside, { recursive: true });
  mkdirSync(f.resultsDir, { recursive: true });
  writeWslRecord(f.resultsDir, {
    host: hostId(),
    requester: f.requesterDir,
    pathMap: [{ logical: f.logical, physical: outside, head: f.head, snapshot: null }],
  });

  const { code, lines } = await call(f, { cmd: "wait", argv: [f.requesterDir], stub: 'console.log("settled");', pushed: false });

  equal(code, 1, JSON.stringify(lines));
  match(text(lines, "err").join("\n"), /is not under /);
  equal(lines.some((message) => message.git), false);
  equal(text(lines, "out").includes("settled"), false, "the refused record was not used to start the engine");
});

// The settled record is still read exactly once, and validation still names its refusal —
// but a settled record whose clone cannot be trusted made no handback happen, so the wait
// fails rather than reporting the engine's clean exit as its own.
test("a forwarded wait fails after naming the settled record whose clone is outside cloneRoot", async () => {
  const { f } = await askFixture("");
  const outside = join(f.base, "outside-clone");
  mkdirSync(outside, { recursive: true });
  const replaced = {
    host: hostId(),
    pathMap: [{ logical: f.logical, physical: outside, head: f.head, snapshot: null }],
  };
  const stub = `
    import { writeFileSync } from "node:fs";
    import { join } from "node:path";
    writeFileSync(join(${JSON.stringify(f.resultsDir)}, "wsl.json"), JSON.stringify(${JSON.stringify(replaced)}));
    console.log("settled");
  `;

  const { code, lines } = await call(f, { cmd: "wait", argv: [f.requesterDir], stub, pushed: false });

  equal(code, EXIT_FAILED, JSON.stringify(lines));
  ok(text(lines, "out").includes("settled"), JSON.stringify(lines));
  match(text(lines, "err").join("\n"), /is not under /);
  equal(lines.some((message) => message.git), false);
});
