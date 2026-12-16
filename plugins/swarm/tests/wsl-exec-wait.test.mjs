// Forwarded wait: the exec boundary hands a run dir to the service's wait path,
// which validates the run's WSL record, builds transfers from it, and keeps the
// engine's exit code. Split out of wsl-exec.test.mjs by subject so that file
// stays under the 500-line bar; the exec boundary tests stay there.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, match, ok } from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import * as requestRepos from "../src/wsl/request-repos.mjs";
import { hostId, winToWsl } from "../src/wsl/paths.mjs";
import { EXIT_CLEAN, EXIT_DEAD, EXIT_FAILED, EXIT_TIMEOUT } from "../src/wait.mjs";
import { readWslRecord, writeWslRecord } from "../src/wsl-record.mjs";
import { runScopeKey } from "../src/worktree.mjs";
import { askFixture, call, fixture, text } from "./helpers/wsl-exec-fixture.mjs";

test("a forwarded wait on a run dir with a WSL record emits its Git transfers and is not refused", async () => {
  const { f } = await askFixture("");

  const { code, lines } = await call(f, {
    cmd: "wait", argv: [f.requesterDir], stub: 'console.log("settled");', pushed: false,
  });

  equal(code, 0, JSON.stringify(lines));
  ok(text(lines, "out").includes("settled"), JSON.stringify(lines));
  deepEqual(lines.find((message) => message.git)?.git, {
    logical: f.logical, name: basename(f.clonePath), prefix: "swarm/" + runScopeKey(f.resultsDir) + "/",
  });
});

test("a forwarded wait leaves a record replaced while it runs untouched and emits transfers built from it", async () => {
  const { f } = await askFixture("");
  const replacement = join(homedir(), "clones", "replacement-clone");
  mkdirSync(replacement, { recursive: true });
  const replaced = {
    host: "replacement",
    requester: "C:\\Users\\a\\runs\\results",
    pathMap: [{ logical: f.logical, physical: replacement, head: f.head, snapshot: null }],
  };
  const stub = `
    import { writeFileSync } from "node:fs";
    import { join } from "node:path";
    writeFileSync(join(${JSON.stringify(f.resultsDir)}, "wsl.json"), JSON.stringify(${JSON.stringify(replaced)}));
    console.log("settled");
  `;

  const { code, lines } = await call(f, { cmd: "wait", argv: [f.requesterDir], stub, pushed: false });

  equal(code, 0, JSON.stringify(lines));
  deepEqual(readWslRecord(f.resultsDir), replaced);
  deepEqual(lines.find((message) => message.git)?.git, {
    logical: f.logical, name: "replacement-clone", prefix: "swarm/" + runScopeKey(f.resultsDir) + "/",
  });
});

test("a forwarded wait on a run whose engine settled with a failed leaf returns its failure and still emits transfers", async () => {
  const { f } = await askFixture("");

  const { code, lines } = await call(f, {
    cmd: "wait", argv: [f.requesterDir], stub: 'console.log("settled"); process.exitCode = 1;', pushed: false,
  });

  equal(code, EXIT_FAILED, JSON.stringify(lines));
  ok(text(lines, "out").includes("settled"), JSON.stringify(lines));
  deepEqual(lines.find((message) => message.git)?.git, {
    logical: f.logical, name: basename(f.clonePath), prefix: "swarm/" + runScopeKey(f.resultsDir) + "/",
  });
});

test("a forwarded wait on a dead or timed-out engine emits no transfers and keeps the engine's code", async () => {
  for (const engineCode of [EXIT_DEAD, EXIT_TIMEOUT]) {
    const { f } = await askFixture("");

    const { code, lines } = await call(f, {
      cmd: "wait", argv: [f.requesterDir], stub: `console.log("settled"); process.exitCode = ${engineCode};`, pushed: false,
    });

    equal(code, engineCode, JSON.stringify(lines));
    equal(lines.some((message) => message.git), false, JSON.stringify(lines));
  }
});

test("a forwarded wait whose settled record stops validating returns a transfer failure, not the engine's clean code", async () => {
  const { f } = await askFixture("");
  const stub = `
    import { writeFileSync } from "node:fs";
    import { join } from "node:path";
    writeFileSync(join(${JSON.stringify(f.resultsDir)}, "wsl.json"), JSON.stringify({
      host: ${JSON.stringify(hostId())}, requester: ${JSON.stringify(f.requesterDir)},
      pathMap: [{ logical: ${JSON.stringify(f.logical)}, physical: "/nowhere/gone", head: ${JSON.stringify(f.head)}, snapshot: null }],
    }));
    console.log("settled");
  `;

  const { code, lines } = await call(f, { cmd: "wait", argv: [f.requesterDir], stub, pushed: false });

  equal(code, EXIT_FAILED, JSON.stringify(lines));
  match(text(lines, "err").join("\n"), /refusing/);
  equal(lines.some((message) => message.git), false, JSON.stringify(lines));
});

test("a forwarded wait whose record is deleted after the engine settles keeps its clean code and emits nothing", async () => {
  const { f } = await askFixture("");
  const stub = `
    import { rmSync } from "node:fs";
    import { join } from "node:path";
    rmSync(join(${JSON.stringify(f.resultsDir)}, "wsl.json"), { force: true });
    console.log("settled");
  `;

  const { code, lines } = await call(f, { cmd: "wait", argv: [f.requesterDir], stub, pushed: false });

  equal(code, EXIT_CLEAN, JSON.stringify(lines));
  ok(text(lines, "out").includes("settled"), JSON.stringify(lines));
  equal(lines.some((message) => message.git), false, JSON.stringify(lines));
  equal(readWslRecord(f.resultsDir), null);
});

test("recordedPathMap reports an absent record distinctly so a wait can treat it as zero transfers", () => {
  const f = fixture();
  let error;
  try {
    requestRepos.recordedPathMap(f.resultsDir, "wait", { settings: {}, cfg: {}, git: () => {}, inPlace: () => false });
  } catch (e) {
    error = e;
  }

  ok(error instanceof requestRepos.NoRunRecordError, error?.message);
});

test("a forwarded wait refuses a record naming a repo outside the allowed roots", async () => {
  const f = fixture();
  mkdirSync(f.resultsDir, { recursive: true });
  writeWslRecord(f.resultsDir, {
    host: hostId(),
    requester: f.requesterDir,
    pathMap: [{ logical: join(dirname(f.base), "outside"), physical: join(homedir(), "clones", "outside"), head: f.head, snapshot: null }],
  });

  const { code, lines } = await call(f, { cmd: "wait", argv: [f.requesterDir], stub: 'console.log("settled");', pushed: false });

  equal(code, 1, JSON.stringify(lines));
  match(text(lines, "err").join("\n"), /is not under any allowedRoots entry/);
  equal(lines.some((message) => message.git), false);
  equal(text(lines, "out").includes("settled"), false, "the refused record was not used to start the engine");
});

test("a forwarded wait with no record runs on and emits no transfers", async () => {
  const f = fixture();
  const { code, lines } = await call(f, { cmd: "wait", argv: [f.requesterDir], stub: 'console.log("settled");', pushed: false });

  equal(code, 0, JSON.stringify(lines));
  ok(text(lines, "out").includes("settled"), JSON.stringify(lines));
  equal(lines.some((message) => message.git), false);
});

test("a forwarded wait given a /mnt spelling keeps the record's requester spelling", async () => {
  const { f } = await askFixture("");
  writeWslRecord(f.resultsDir, { ...readWslRecord(f.resultsDir), requester: "C:\\Users\\a\\runs\\results" });
  const spelled = winToWsl(f.requesterDir);
  const stub = `console.log(${JSON.stringify("resultsDir: " + f.resultsDir)});`;

  const { code, lines } = await call(f, { cmd: "wait", argv: [spelled], stub, pushed: false });

  equal(code, 0, JSON.stringify(lines));
  equal(text(lines, "out").includes("resultsDir: " + f.resultsDir), true, JSON.stringify(lines));
  equal(readWslRecord(f.resultsDir).requester, "C:\\Users\\a\\runs\\results");
});
