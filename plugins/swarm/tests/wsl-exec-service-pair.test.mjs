// The service's ask/prune/wait lookup must address the dir that actually holds the run and record
// the run's own requester spelling, not one re-derived from the path this request happened to name.
// During the cutover the requester spelling moves to output/ while the service store can still be
// keyed from the pre-move base, so the spelling's own key misses and the run would be lost.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, ok } from "node:assert/strict";
import { cpSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { askFixture, call, finishedRun } from "./helpers/wsl-exec-fixture.mjs";
import { serviceRunDir, serviceRunsRoot } from "../src/wsl/run-dirs.mjs";
import { readWslRecord, writeWslRecord } from "../src/wsl-record.mjs";

test("ask addresses the legacy-keyed service dir and re-records the run's own spelling", async () => {
  const { f } = await askFixture("");
  const parent = join(f.base, "swarm");
  const handed = join(parent, "output", "results");
  const legacySpelling = join(parent, "runs", "results");
  const legacyDir = serviceRunDir(legacySpelling, serviceRunsRoot());
  mkdirSync(join(legacyDir, ".."), { recursive: true });
  cpSync(f.resultsDir, legacyDir, { recursive: true });
  writeWslRecord(legacyDir, { ...readWslRecord(legacyDir), requester: legacySpelling });

  const calls = [];
  let engineArgs;
  const { code, lines } = await call(f, {
    cmd: "ask", argv: [handed, "leaf", "why?"], stub: "", pushed: false,
    seams: {
      // The recognised-anchor swap: the handed output/ spelling's other spelling is runs/.
      swapAnchor: (path) => (path === handed ? legacySpelling : path),
      resolveServiceRun: (root, { key, name, record }) => {
        calls.push({ root, key, name, record });
        return { id: `${key}/${name}`, serviceDir: legacyDir, requesterDir: record?.requester ?? legacySpelling };
      },
      spawnEngine: async ({ args }) => {
        engineArgs = args;
        return 0;
      },
    },
  });

  equal(code, 0, JSON.stringify(lines));
  equal(engineArgs[2], legacyDir, "the engine was pointed at a directory that does not hold the run");
  equal(readWslRecord(legacyDir).requester, legacySpelling, "the run's own spelling was replaced by the handed one");
  equal(calls.length, 1);
  equal(calls[0].root, serviceRunsRoot());
  equal(calls[0].name, "results");
  equal(calls[0].record.requester, legacySpelling);
  ok(!existsSync(serviceRunDir(handed, serviceRunsRoot())), "a fresh dir was minted under the handed spelling");
});

test("prune resolves the same paired dir before it refuses a live run", async () => {
  const { f } = await askFixture("");
  const parent = join(f.base, "swarm");
  const handed = join(parent, "output", "results");
  const legacySpelling = join(parent, "runs", "results");
  const legacyDir = serviceRunDir(legacySpelling, serviceRunsRoot());
  mkdirSync(join(legacyDir, ".."), { recursive: true });
  cpSync(f.resultsDir, legacyDir, { recursive: true });
  writeWslRecord(legacyDir, { ...readWslRecord(legacyDir), requester: legacySpelling });
  finishedRun(legacyDir);

  let engineArgs;
  const { code, lines } = await call(f, {
    cmd: "prune", argv: [handed], stub: "", pushed: false, live: true,
    seams: {
      swapAnchor: (path) => (path === handed ? legacySpelling : path),
      resolveServiceRun: (root, { key, name, record }) => ({ id: `${key}/${name}`, serviceDir: legacyDir, requesterDir: record?.requester ?? legacySpelling }),
      spawnEngine: async ({ args }) => {
        engineArgs = args;
        return 0;
      },
    },
  });

  equal(code, 0, JSON.stringify(lines));
  deepEqual(engineArgs.slice(1, 3), ["prune", legacyDir]);
  equal(readWslRecord(legacyDir).requester, legacySpelling);
});
