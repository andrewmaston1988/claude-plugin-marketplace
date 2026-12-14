// The preview has to name a write Codex's sandbox will refuse before the operator
// confirms — and stay quiet about an outputDir the runner does grant as --add-dir.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, ok } from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runCliInProcess } from "./helpers/cli.mjs";
import { tmp } from "./helpers/cli-fixture.mjs";

const cfg = { providers: { codex: { enabled: true } } };
// Imported per test so each row fails on its own when the module is absent.
const preview = () => import("../src/codex-write-preview.mjs");

test("codex write: a codex leaf whose outputDir outside its cwd is not writable warns at preview", async () => {
  const dir = tmp();
  try {
    const outputDir = join(dir, "..", "artifacts");
    const manifest = join(dir, "plan.json");
    writeFileSync(manifest, JSON.stringify({
      resultsDir: "out",
      tasks: [{ id: "plan", prompt: "write the plan", provider: "codex", model: "gpt-6-luna", outputDir: "../artifacts" }],
    }));
    // The same line the preview must print, derived from the declared roots.
    const { codexWriteLines } = await preview();
    deepEqual(codexWriteLines([{ id: "plan", provider: "codex", cwd: dir, outputDir }], cfg), [
      `codex write: plan must write ${outputDir}, outside its writable roots — ask the operator, and offer to add it to the task's writeRoots`,
    ]);
    const r = await runCliInProcess(["run", manifest], {
      cwd: dir,
      env: { SWARM_HOME: join(dir, "home") },
      config: { providers: { codex: { enabled: true, allowedRoots: [dir] } } },
    });
    equal(r.status, 0, r.stdout + r.stderr);
    ok(r.stdout.includes(`codex write: plan must write ${outputDir}, outside its writable roots`), r.stdout);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("codex write: a writer's outputDir is appended to its roots at spawn, so the preview stays silent", async () => {
  // runTask appends outputDir to writeRoots for a task with write tools, and
  // buildCodexInvocation passes every root as --add-dir — even outside the cwd.
  const { codexWriteLines } = await preview();
  const base = join(tmpdir(), "swarm-codex-preview");
  const writer = { id: "plan", provider: "codex", cwd: join(base, "repo"), outputDir: join(base, "artifacts"), allowedTools: "Read,Edit,Bash" };
  deepEqual(codexWriteLines([writer], cfg), []);
});
