import "./helpers/isolate-home.mjs"; import { test } from "node:test";
import { equal, deepEqual, ok, throws } from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { buildDispatch } from "../src/dispatch.mjs";
import { loadManifest } from "./helpers/repo-io.mjs";

test("Codex dispatch: provider registry selects exact fresh argv, runner, and parser", (t) => {
  // Outside any repo: a writer inside one also gets the git common dir as --add-dir.
  const root = mkdtempSync(join(tmpdir(), "swarm-codex-dispatch-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cfg = {
    providers: {
      claude: { enabled: true },
      ollama: { enabled: true, allowedRoots: [root] },
      codex: { enabled: true, path: "codex", sandbox: "workspace-write", allowedRoots: [root] },
    },
  };
  const d = buildDispatch({
    provider: "codex", model: "gpt-5-codex", effort: "high", allowedTools: "Read,Edit,Bash",
    cwd: root, originalCwd: root, additionalDirs: ["C:/repo/shared"],
  }, "inspect the tree", cfg);
  deepEqual(d.argv, [
    "codex", "exec", "--json", "--model", "gpt-5-codex", "-c", 'model_reasoning_effort="high"',
    "--sandbox", "workspace-write", "--add-dir", "C:/repo/shared", "inspect the tree",
  ]);
  equal(d.runner, "codex");
  equal(d.parser, "codex");
  // The key is always present, empty when the task carries no writeRoots — a key
  // that appeared only for writers would let a parent process's value leak into
  // every reader the engine spawns.
  deepEqual(d.env, { SWARM_WRITE_GUARD_ROOTS: "" });
});

// schemaPath travels as a buildDispatch option into the runner context; without that
// forwarding an authored `returns` never reaches the codex runner at all.
test("Codex dispatch: options.schemaPath reaches the runner context for a returns task", () => {
  const root = process.cwd();
  const cfg = {
    providers: {
      claude: { enabled: true },
      ollama: { enabled: true, allowedRoots: [root] },
      codex: { enabled: true, path: "codex", allowedRoots: [root] },
    },
  };
  const d = buildDispatch({
    provider: "codex", model: "gpt-5-codex", returns: { type: "object" },
    cwd: root, originalCwd: root,
  }, "inspect", cfg, { schemaPath: "C:/run/a.schema.json" });
  const i = d.argv.indexOf("--output-schema");
  ok(i > 1, d.argv.join(" "));
  equal(d.argv[i + 1], "C:/run/a.schema.json");
});

test("Codex leaf with no manifest effort dispatches medium", () => {
  const dir = mkdtempSync(join(tmpdir(), "swarm-dispatch-effort-"));
  try {
    const manifest = join(dir, "plan.json");
    writeFileSync(manifest, JSON.stringify({
      tasks: [{ id: "codex", prompt: "inspect", model: "gpt-5.5", provider: "codex" }],
    }));
    const cfg = {
      providers: {
        claude: { enabled: true },
        ollama: { enabled: true, allowedRoots: [dir] },
        codex: { enabled: true, path: "codex", allowedRoots: [dir] },
      },
    };
    const plan = loadManifest(manifest, cfg, dir, {
      cache: [{ provider: "codex", model: "gpt-5.5", efforts: ["low", "medium", "high", "xhigh"] }],
    });
    equal(plan.tasks[0].effort, "medium");
    const d = buildDispatch({ ...plan.tasks[0], effort: undefined }, "inspect", cfg);
    equal(d.argv[d.argv.indexOf("model_reasoning_effort=\"medium\"") - 1], "-c");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The engine's write targets reach Codex as native directory arguments: a `file`
// target contributes its containing directory, because --add-dir has no file-level
// equivalent. Anything already writable — the primary cwd — is not repeated.
test("Codex dispatch: writeRoots become workspace-write plus de-duplicated --add-dir pairs", () => {
  const dir = mkdtempSync(join(tmpdir(), "swarm-codex-roots-"));
  try {
    const run = join(dir, "run");
    const cfg = { providers: { codex: { enabled: true, path: "codex", sandbox: "workspace-write", allowedRoots: [dir] } } };
    const d = buildDispatch({
      provider: "codex", model: "gpt-5-codex", effort: "high", allowedTools: "Read,Write",
      cwd: join(dir, "repo"), originalCwd: join(dir, "repo"),
      writeRoots: [
        { path: join(run, "scratch-__digest"), kind: "directory" },
        { path: join(run, "report.md"), kind: "file" },
        // already covered by the pair above — the file target's own directory
        { path: join(run, "report-again.md"), kind: "file" },
      ],
    }, "write the report", cfg);
    equal(d.argv[d.argv.indexOf("--sandbox") + 1], "workspace-write");
    const addDirs = d.argv.reduce((acc, v, i) => (v === "--add-dir" ? [...acc, d.argv[i + 1]] : acc), []);
    deepEqual(addDirs, [join(run, "scratch-__digest"), run]);
    equal(d.runner, "codex");
    equal(d.parser, "codex");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// The adapter boundary moved by one key: settings.env reaches the spawn env, and
// every other key is still refused rather than silently dropped.
test("Codex dispatch: settings.env is accepted, other settings keys are refused, writeRoots are not", () => {
  const dir = mkdtempSync(join(tmpdir(), "swarm-codex-roots-"));
  try {
    const cfg = { providers: { codex: { enabled: true, path: "codex", allowedRoots: [dir] } } };
    const base = { provider: "codex", model: "gpt-5-codex", allowedTools: "Read", cwd: dir, originalCwd: dir };
    const d = buildDispatch({ ...base, settings: { env: { X: "1" } } }, "inspect", cfg);
    equal(d.env.X, "1", "the task's env reaches the leaf");
    ok(!d.argv.includes("--settings"), "Codex has no --settings flag");
    throws(
      () => buildDispatch({ ...base, settings: { permissions: { allow: ["Read"] } } }, "inspect", cfg),
      /settings\.env.*permissions/s
    );
    const rooted = buildDispatch({ ...base, allowedTools: "Read,Write", writeRoots: [{ path: join(dir, "run", "report.md"), kind: "file" }] }, "inspect", cfg);
    ok(rooted.argv.includes("--add-dir"), rooted.argv.join(" "));
    ok(!rooted.argv.includes("--settings"));
    deepEqual(JSON.parse(rooted.env.SWARM_WRITE_GUARD_ROOTS), [join(dir, "run", "report.md")]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("Codex dispatch refuses contextWindow instead of ignoring it", () => {
  const root = process.cwd();
  const cfg = {
    providers: {
      codex: { enabled: true, path: "codex", allowedRoots: [root] },
    },
  };
  throws(
    () => buildDispatch({
      provider: "codex", model: "gpt-5-codex", contextWindow: "1m", allowedTools: "Read",
      cwd: root, originalCwd: root,
    }, "inspect", cfg),
    /Codex tasks do not support contextWindow/
  );
});

test("Codex dispatch: resume is native and safety gates run before invocation construction", () => {
  const root = process.cwd();
  const base = {
    provider: "codex", model: "gpt-5-codex", allowedTools: "Read", cwd: root, originalCwd: root,
  };
  const cfg = { providers: { codex: { enabled: true, path: "codex", allowedRoots: [root] } } };
  const resumed = buildDispatch({ ...base, resume: "thread-1" }, "follow up", cfg);
  equal(resumed.argv[resumed.argv.indexOf("--sandbox") + 1], "read-only");
  equal(resumed.argv[resumed.argv.indexOf("resume") + 1], "thread-1");
  equal(resumed.argv.at(-1), "follow up");

  throws(() => buildDispatch(base, "blocked", { providers: { codex: { enabled: false, allowedRoots: [root] } } }), /disabled/i);
  // A sibling of root, not a drive-letter literal: "C:/outside" is RELATIVE on posix,
  // so isUnderRoot resolves it under cwd and the gate never fires.
  const outside = resolve(root, "..", "swarm-outside-root");
  throws(() => buildDispatch({ ...base, cwd: outside, originalCwd: outside }, "blocked", cfg), /allowedRoots|governance/i);
});
