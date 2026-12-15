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

// A read-only sandbox denies every write, its cwd included — no root list covers the
// outputDir, so the line names the fix (workspace-write) instead of a root to add.
const RO_LINE = (id, out) =>
  `codex write: ${id} must write ${out}, but its sandbox is read-only — it needs workspace-write, which a leaf with write tools gets`;

test("codex write: a read-only codex leaf's outputDir inside its cwd is still unwritable, and the preview says so", async () => {
  const { codexWriteLines } = await preview();
  const repo = join(tmpdir(), "swarm-codex-preview-ro", "repo");
  const out = join(repo, "out");
  const reader = { id: "plan", provider: "codex", cwd: repo, outputDir: out };
  deepEqual(codexWriteLines([reader], cfg), [RO_LINE("plan", out)]);
});

test("codex write: a read-only codex leaf whose outputDir outside its cwd warns that its sandbox is read-only", async () => {
  const dir = tmp();
  try {
    const outputDir = join(dir, "..", "artifacts");
    const manifest = join(dir, "plan.json");
    writeFileSync(manifest, JSON.stringify({
      resultsDir: "out",
      tasks: [{ id: "plan", prompt: "write the plan", provider: "codex", model: "gpt-6-luna", outputDir: "../artifacts" }],
    }));
    const { codexWriteLines } = await preview();
    deepEqual(codexWriteLines([{ id: "plan", provider: "codex", cwd: dir, outputDir }], cfg), [
      RO_LINE("plan", outputDir),
    ]);
    const r = await runCliInProcess(["run", manifest], {
      cwd: dir,
      env: { SWARM_HOME: join(dir, "home") },
      config: { providers: { codex: { enabled: true, allowedRoots: [dir] } } },
    });
    equal(r.status, 0, r.stdout + r.stderr);
    ok(r.stdout.includes(`codex write: plan must write ${outputDir}, but its sandbox is read-only`), r.stdout);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("codex write: an unusable sandbox word warns its roots are unknown instead of approving", async () => {
  const { codexWriteLines } = await preview();
  const repo = join(tmpdir(), "swarm-codex-preview-bad", "repo");
  const out = join(repo, "out");
  const bad = { id: "plan", provider: "codex", cwd: repo, outputDir: out, sandbox: "full-access" };
  deepEqual(codexWriteLines([bad], cfg), [
    `codex write: plan must write ${out}, outside its writable roots — ask the operator, and offer to add it to the task's writeRoots`,
  ]);
});

test("codex write: a digest writer gets no outputDir grant, so an outside-cwd outputDir still warns", async () => {
  const { codexWriteLines } = await preview();
  const repo = join(tmpdir(), "swarm-codex-preview-digest", "repo");
  const out = join(tmpdir(), "swarm-codex-preview-digest", "artifacts");
  const digest = { id: "digest", provider: "codex", cwd: repo, outputDir: out, isDigest: true, allowedTools: "Read,Edit,Bash" };
  deepEqual(codexWriteLines([digest], cfg), [
    `codex write: digest must write ${out}, outside its writable roots — ask the operator, and offer to add it to the task's writeRoots`,
  ]);
});

test("codex write: a writer's outputDir is appended to its roots at spawn, so the preview stays silent", async () => {
  // runTask appends outputDir to writeRoots for a task with write tools, and
  // buildCodexInvocation passes every root as --add-dir — even outside the cwd.
  const { codexWriteLines } = await preview();
  const base = join(tmpdir(), "swarm-codex-preview");
  const writer = { id: "plan", provider: "codex", cwd: join(base, "repo"), outputDir: join(base, "artifacts"), allowedTools: "Read,Edit,Bash" };
  deepEqual(codexWriteLines([writer], cfg), []);
});
