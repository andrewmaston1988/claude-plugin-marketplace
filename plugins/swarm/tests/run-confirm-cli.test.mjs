// Rows 1-9 of swarm-run-confirm (3c and 10 live on the hook tests).
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, match, ok } from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { confirmToken, runCliInProcess, runValidated } from "./helpers/cli.mjs";
import { tmp } from "./helpers/cli-fixture.mjs";
import { snap, seg } from "./helpers/cost-snapshots.mjs";
import { call, fixture, text } from "./helpers/wsl-exec-fixture.mjs";
import { CFG } from "./helpers/manifest-fixtures.mjs";
import { consumeToken, issueToken, validationKey } from "../src/validated.mjs";
import { loadManifest } from "../src/manifest.mjs";
import { writeRosterEntry } from "../src/roster.mjs";
import { taskKey } from "../src/task-key.mjs";
import { REFUSAL_N } from "../src/seats.mjs";

const MODEL = "claude-haiku-4-5-20251001";
const SEAT = "dom:cloud";
const CHAMP = "champ:cloud";

const leaf = (over = {}) => ({ id: "lane", prompt: "do it", provider: "claude", model: MODEL, ...over });

function world(tasks, extra = {}) {
  const dir = tmp();
  const path = join(dir, "m.json");
  writeFileSync(path, JSON.stringify({ resultsDir: "out", tasks, ...extra }));
  return { dir, path, env: { SWARM_HOME: join(dir, "home"), SWARM_SHIM_OUTPUT: "done" } };
}

const cli = (w, args) => runCliInProcess(args, { cwd: w.dir, env: w.env });
const cleanup = (w) => rmSync(w.dir, { recursive: true, force: true });

function matchingKey(w, id) {
  const cfg = { ...CFG, providers: { ...CFG.providers, ollama: { enabled: true, allowedRoots: [w.dir] } } };
  const plan = loadManifest(w.path, cfg, w.dir, { previewResume: true });
  return taskKey(plan.tasks.find((t) => t.id === id));
}

// The seat fixtures' config: governance refuses any provider whose roots do not name the
// cwd (claude as well as ollama once a config file exists), the seat check reads nothing
// unless grading is on (config.default.json ships it off), and a seat must be enabled to
// be dispatched. configOverlay reads this file as the base config.
function seatConfig(w) {
  mkdirSync(w.env.SWARM_HOME, { recursive: true });
  const providers = {
    claude: { enabled: true, allowedRoots: [w.dir] },
    ollama: { enabled: true, allowedRoots: [w.dir] },
  };
  writeFileSync(join(w.env.SWARM_HOME, "config.json"), JSON.stringify({ grading: { enabled: true }, providers }));
  return w;
}

function writePrior(dir, id, body) {
  mkdirSync(join(dir, "out", "results"), { recursive: true });
  writeFileSync(join(dir, "out", "results", `${id}.json`), JSON.stringify({ id, ...body }));
  writeFileSync(join(dir, "out", "run.log"), '{"ts":"2026-11-15T10:00:00.000Z","event":"run-start","tasks":[]}\n');
  writeFileSync(join(dir, "out", "summary.json"), JSON.stringify({ finished: "2026-11-15T10:05:00.000Z" }));
}

function seatWorld() {
  const w = world([leaf({ provider: "ollama", model: SEAT })]);
  const gradedRow = (model, score, i) => JSON.stringify({
    resultsDir: `C:/runs/${model}-${i}`, leaf: `l${i}`, model, domain: "node", outcome: "completed",
    grades: { adherence: score, handoff: score, truthfulness: score, depth: score },
    note: "", assessedBy: { session: "s1", date: "2026-11-15" },
  });
  const store = (model, score, n) => Array.from({ length: n }, (_, i) => gradedRow(model, score, i));
  writeFileSync(join(w.env.SWARM_HOME, "model-scores.jsonl"),
    [...store(SEAT, 6, REFUSAL_N - 1), ...store(CHAMP, 9, REFUSAL_N)].join("\n") + "\n");
  writeRosterEntry("ollama", {
    hydratedAt: Date.now(), source: null,
    models: [{ provider: "ollama", model: CHAMP }, { provider: "ollama", model: SEAT }],
  }, { SWARM_HOME: w.env.SWARM_HOME });
  writeFileSync(join(w.env.SWARM_HOME, "usage-history.jsonl"),
    JSON.stringify(snap(1, [seg("dom", 2000, 60), seg("champ", 2000, 10)], 50)) + "\n");
  w.scores = (n) => [...store(SEAT, 6, n), ...store(CHAMP, 9, REFUSAL_N)].join("\n") + "\n";
  return seatConfig(w);
}

test("row 1: swarm run previews, prints confirm, and dispatches nothing", async () => {
  const w = world([leaf()]);
  try {
    const r = await cli(w, ["run", w.path]);
    equal(r.status, 0, r.stdout + r.stderr);
    ok(r.stdout.includes("manifest OK"), r.stdout);
    ok(r.stdout.includes("resultsDir:"), r.stdout);
    ok(confirmToken(r.stdout), r.stdout);
    ok(!existsSync(join(w.dir, "out", "run.log")), "preview writes no run.log");
    ok(!existsSync(join(w.dir, "out", "results", "lane.json")), "preview writes no result");
  } finally { cleanup(w); }
});

test("row 2: the printed token dispatches", async () => {
  const w = world([leaf()]);
  try {
    const r = await runValidated(["run", w.path], { inProcess: true, cwd: w.dir, env: w.env });
    equal(r.status, 0, r.stdout + r.stderr);
    ok(existsSync(join(w.dir, "out", "results", "lane.json")));
    equal(JSON.parse(readFileSync(join(w.dir, "out", "results", "lane.json"), "utf8")).ok, true);
  } finally { cleanup(w); }
});

test("row 3: a wrong token reprints a fresh confirm and does not dispatch", async () => {
  const w = world([leaf()]);
  try {
    const preview = await cli(w, ["run", w.path]);
    const token = confirmToken(preview.stdout);
    const r = await cli(w, ["run", w.path, "--confirm", "ffffffffffff"]);
    equal(r.status, 1, r.stdout + r.stderr);
    ok(r.stdout.includes("manifest OK"), r.stdout);
    const next = confirmToken(r.stdout);
    ok(next && next !== token && next !== "ffffffffffff", r.stdout);
    ok(!existsSync(join(w.dir, "out", "run.log")));
    const ok2 = await cli(w, ["run", w.path, "--confirm", next]);
    equal(ok2.status, 0, ok2.stdout + ok2.stderr);
  } finally { cleanup(w); }
});

test("row 3: a used token and a later preview's supersession both refuse", async () => {
  const w = world([leaf()]);
  try {
    const first = confirmToken((await cli(w, ["run", w.path])).stdout);
    equal((await cli(w, ["run", w.path, "--confirm", first])).status, 0);
    const used = await cli(w, ["run", w.path, "--confirm", first]);
    equal(used.status, 1, used.stdout + used.stderr);
    ok(confirmToken(used.stdout), used.stdout);

    const a = confirmToken((await cli(w, ["run", w.path])).stdout);
    const b = confirmToken((await cli(w, ["run", w.path])).stdout);
    ok(a && b && a !== b, `${a} ${b}`);
    // b superseded a, so a is refused. A refused confirm reprints a fresh token and stores it
    // (row 3), so that reprint is the one that now confirms.
    const superseded = await cli(w, ["run", w.path, "--confirm", a]);
    equal(superseded.status, 1, superseded.stdout + superseded.stderr);
    const reprinted = confirmToken(superseded.stdout);
    ok(reprinted && reprinted !== b, superseded.stdout);
    equal((await cli(w, ["run", w.path, "--confirm", reprinted])).status, 0);

    const beforeEdit = confirmToken((await cli(w, ["run", w.path])).stdout);
    // Add a task rather than touch "lane": lane already finished, so changing its definition
    // would be a row 4 refusal and no fresh token. This edit stays a stale-bytes case only.
    writeFileSync(w.path, JSON.stringify({ resultsDir: "out", tasks: [leaf(), leaf({ id: "extra" })] }));
    const edited = await cli(w, ["run", w.path, "--confirm", beforeEdit]);
    equal(edited.status, 1, edited.stdout + edited.stderr);
    const fresh = confirmToken(edited.stdout);
    ok(fresh && fresh !== beforeEdit, edited.stdout);
    equal((await cli(w, ["run", w.path, "--confirm", fresh])).status, 0);
  } finally { cleanup(w); }
});

test("row 3a: two previews print different tokens; only the second confirms", async () => {
  const w = world([leaf()]);
  try {
    const a = confirmToken((await cli(w, ["run", w.path])).stdout);
    const b = confirmToken((await cli(w, ["run", w.path])).stdout);
    ok(a !== b, `${a} ${b}`);
    // Only the newest preview's token is stored: b confirms, and a is refused once it is spent.
    equal((await cli(w, ["run", w.path, "--confirm", b])).status, 0);
    equal((await cli(w, ["run", w.path, "--confirm", a])).status, 1);
  } finally { cleanup(w); }
});

test("row 3b: a seat that becomes dominated on confirm leaves the token unconsumed", async () => {
  const w = seatWorld();
  try {
    const preview = await cli(w, ["run", w.path]);
    equal(preview.status, 0, preview.stdout + preview.stderr);
    const token = confirmToken(preview.stdout);
    writeFileSync(join(w.env.SWARM_HOME, "model-scores.jsonl"), w.scores(REFUSAL_N));
    const refused = await cli(w, ["run", w.path, "--confirm", token]);
    equal(refused.status, 1, refused.stdout + refused.stderr);
    ok(refused.stderr.includes("manifest validation failed:"), refused.stderr);
    ok(refused.stderr.includes("dominated by"), refused.stderr);
    ok(!existsSync(join(w.dir, "out", "run.log")));
    equal(consumeToken(validationKey([w.path]), token, w.env), true, "the token survived the refused confirm");
  } finally { cleanup(w); }
});

test("row 4: a changed finished leaf is refused at preview and confirm, including --force and --redo", async () => {
  const w = world([leaf({ id: "a" })]);
  try {
    writePrior(w.dir, "a", { ok: true, key: "0000000000000000" });
    for (const args of [["run", w.path], ["run", w.path, "--force"], ["run", w.path, "--redo", "a"]]) {
      const r = await cli(w, args);
      equal(r.status, 1, `${args.join(" ")}: ${r.stdout}${r.stderr}`);
      ok(r.stderr.includes("manifest validation failed:"), r.stderr);
      ok(r.stderr.includes("a finished under a different definition"), r.stderr);
      ok(r.stderr.includes("swarm ask"), r.stderr);
    }
    const token = issueToken(validationKey([w.path]), w.env);
    const confirm = await cli(w, ["run", w.path, "--confirm", token, "--force"]);
    equal(confirm.status, 1, confirm.stdout + confirm.stderr);
    ok(confirm.stderr.includes("a finished under a different definition"), confirm.stderr);
    ok(!existsSync(join(w.dir, "out", "heartbeat")));
  } finally { cleanup(w); }
});

test("row 4a: a stopped resume is preview-only without --confirm, and a reseated unfinished leaf is judged", async () => {
  const done = leaf({ id: "done" });
  const open = leaf({ id: "open", prompt: "still going", after: ["done"] });
  const w = world([done, open]);
  try {
    writePrior(w.dir, "done", { ok: true, key: matchingKey(w, "done") });
    const preview = await cli(w, ["run", w.path]);
    equal(preview.status, 0, preview.stdout + preview.stderr);
    ok(confirmToken(preview.stdout), preview.stdout);
    const log = readFileSync(join(w.dir, "out", "run.log"), "utf8");
    equal(log.trim().split("\n").length, 1, "preview must not append a new engine");
    ok(!existsSync(join(w.dir, "out", "results", "open.json")));

    const seated = seatConfig(world([done, { ...open, provider: "ollama", model: SEAT }]));
    try {
      writePrior(seated.dir, "done", { ok: true, key: matchingKey(seated, "done") });
      const graded = (model, score, i) => JSON.stringify({
        resultsDir: `C:/runs/${model}-${i}`, leaf: `l${i}`, model, domain: "node", outcome: "completed",
        grades: { adherence: score, handoff: score, truthfulness: score, depth: score },
        note: "", assessedBy: { session: "s1", date: "2026-11-15" },
      });
      writeFileSync(join(seated.env.SWARM_HOME, "model-scores.jsonl"), [
        ...Array.from({ length: REFUSAL_N }, (_, i) => graded(SEAT, 6, i)),
        ...Array.from({ length: REFUSAL_N }, (_, i) => graded(CHAMP, 9, i)),
      ].join("\n") + "\n");
      writeRosterEntry("ollama", {
        hydratedAt: Date.now(), source: null,
        models: [{ provider: "ollama", model: CHAMP }, { provider: "ollama", model: SEAT }],
      }, { SWARM_HOME: seated.env.SWARM_HOME });
      writeFileSync(join(seated.env.SWARM_HOME, "usage-history.jsonl"),
        JSON.stringify(snap(1, [seg("dom", 2000, 60), seg("champ", 2000, 10)], 50)) + "\n");
      const r = await cli(seated, ["run", seated.path]);
      equal(r.status, 1, r.stdout + r.stderr);
      ok(r.stderr.includes("task 'open'"), r.stderr);
      ok(r.stderr.includes("dominated by"), r.stderr);
    } finally { cleanup(seated); }
  } finally { cleanup(w); }
});

test("row 5: failed, new and unfinished changed definitions are not refused", async () => {
  const w = world([
    leaf({ id: "failed" }),
    leaf({ id: "fresh" }),
    leaf({ id: "open" }),
  ]);
  try {
    writePrior(w.dir, "failed", { ok: false, key: "1111111111111111" });
    writePrior(w.dir, "open", { ok: true, key: "2222222222222222" });
    writeFileSync(join(w.dir, "out", "results", "open.json"), JSON.stringify({ id: "open", ok: false, key: "2222222222222222" }));
    const r = await cli(w, ["run", w.path]);
    equal(r.status, 0, r.stdout + r.stderr);
    ok(confirmToken(r.stdout), r.stdout);
    ok(!r.stderr.includes("finished under a different definition"), r.stderr);
  } finally { cleanup(w); }
});

test("row 6: a keyless legacy ok result is not refused", async () => {
  const w = world([leaf({ id: "legacy" })]);
  try {
    writePrior(w.dir, "legacy", { ok: true });
    const r = await cli(w, ["run", w.path]);
    equal(r.status, 0, r.stdout + r.stderr);
    ok(confirmToken(r.stdout), r.stdout);
    ok(!r.stderr.includes("finished under a different definition"), r.stderr);
  } finally { cleanup(w); }
});

test("row 7: a seat or placement refusal stops --confirm, not only the preview", async () => {
  const w = seatWorld();
  try {
    writeFileSync(join(w.env.SWARM_HOME, "model-scores.jsonl"), w.scores(REFUSAL_N));
    const preview = await cli(w, ["run", w.path]);
    equal(preview.status, 1, preview.stdout + preview.stderr);
    ok(preview.stderr.includes("dominated by"), preview.stderr);
    const token = issueToken(validationKey([w.path]), w.env);
    const confirm = await cli(w, ["run", w.path, "--confirm", token]);
    equal(confirm.status, 1, confirm.stdout + confirm.stderr);
    ok(confirm.stderr.includes("dominated by"), confirm.stderr);
    equal(consumeToken(validationKey([w.path]), token, w.env), true);
  } finally { cleanup(w); }

  const dir = tmp();
  try {
    const manifest = join(dir, "plan.json");
    writeFileSync(manifest, JSON.stringify({ resultsDir: "out", tasks: [{ id: "a", prompt: "x", provider: "codex", model: "gpt-6-luna" }] }));
    const env = { SWARM_HOME: join(dir, "home") };
    const config = { providers: { codex: { enabled: true, path: join(dir, "no-such-codex"), allowedRoots: [dir] } } };
    const preview = await runCliInProcess(["run", manifest], { cwd: dir, env: { ...env, WSL_DISTRO_NAME: undefined }, config });
    equal(preview.status, 0, preview.stdout + preview.stderr);
    const token = confirmToken(preview.stdout);
    const confirm = await runCliInProcess(["run", manifest, "--confirm", token], {
      cwd: dir, env: { ...env, WSL_DISTRO_NAME: "my-distro" }, config,
    });
    equal(confirm.status, 1, confirm.stdout + confirm.stderr);
    match(confirm.stderr, /provider 'codex' cannot dispatch/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("row 8: the WSL preview's printed token is the one confirm accepts", async () => {
  const f = fixture();
  const previewStub = `
    import { randomBytes } from "node:crypto";
    import { mkdirSync, renameSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    const key = process.env.SWARM_CONFIRM_KEY;
    const token = randomBytes(6).toString("hex");
    const dir = join(process.env.SWARM_HOME, "validated");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, key);
    const tmp = path + ".tmp";
    writeFileSync(tmp, JSON.stringify({ token }) + "\\n");
    renameSync(tmp, path);
    console.log("confirm: swarm run m.json --confirm " + token);
  `;
  const preview = await call(f, { cmd: "run", argv: ["m.json"], stub: previewStub });
  equal(preview.code, 0, JSON.stringify(preview.lines));
  const line = text(preview.lines, "out").find((l) => l.startsWith("confirm: "));
  const token = confirmToken(line + "\n");
  ok(token, JSON.stringify(preview.lines));
  const confirm = await call(f, {
    cmd: "run", argv: ["m.json", "--confirm", token],
    stub: 'console.log("dispatched");',
  });
  equal(confirm.code, 0, JSON.stringify(confirm.lines));
  ok(text(confirm.lines, "out").includes("dispatched"), JSON.stringify(confirm.lines));
});

// Cursor's allowlist is the only shell control (swarm never passes --force), so the
// preview must show it before the operator confirms.
const cursorLeaf = (over = {}) => ({ id: "lane", prompt: "do it", provider: "cursor", model: "composer-2.5", ...over });

test("a cursor manifest preview prints the Cursor shell allowlist line", async () => {
  const w = world([cursorLeaf()]);
  try {
    mkdirSync(join(w.env.SWARM_HOME, ".cursor"), { recursive: true });
    writeFileSync(join(w.env.SWARM_HOME, ".cursor", "cli-config.json"), JSON.stringify({ permissions: { allow: ["Shell(git)"] } }));
    const r = await runCliInProcess(["run", w.path], { cwd: w.dir, env: w.env, config: { providers: { cursor: { enabled: true, allowedRoots: [w.dir] } } } });
    equal(r.status, 0, r.stdout + r.stderr);
    match(r.stdout, /cursor shell: allows Shell\(git\)/);
    match(r.stdout, /any other program a leaf runs is refused/);
  } finally { cleanup(w); }
});

test("a manifest with no cursor leaf prints no Cursor shell allowlist line", async () => {
  const w = world([leaf()]);
  try {
    const r = await cli(w, ["run", w.path]);
    equal(r.status, 0, r.stdout + r.stderr);
    ok(!r.stdout.includes("cursor shell:"), r.stdout);
  } finally { cleanup(w); }
});

test("row 9: swarm validate exits 1 and names swarm run <ref>", async () => {
  const w = world([leaf()]);
  try {
    const r = await cli(w, ["validate", w.path]);
    equal(r.status, 1, r.stdout + r.stderr);
    ok(r.stderr.includes("validate is gone"), r.stderr);
    ok(r.stderr.includes(`swarm run ${w.path}`), r.stderr);
  } finally { cleanup(w); }
});
