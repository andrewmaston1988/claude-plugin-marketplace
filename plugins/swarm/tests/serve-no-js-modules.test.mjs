// Deletion gate (Stage 3b): proves every ported JS dashboard server module is
// deleted and no file in plugins/swarm/{src,scripts,tests} imports one.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { MODEL_HOST_METHODS } from "../scripts/serve-model.mjs";

const PLUGIN_ROOT = fileURLToPath(new URL("..", import.meta.url));
const DELETED_MODULES = [
  "server.mjs",
  "daemon.mjs",
  "log.mjs",
  "page-assets.mjs",
  "brand-assets.mjs",
  "icon.mjs",
  "logos.mjs",
  "doctor.mjs",
  "tray.mjs",
  "update-watch.mjs",
  "estate.mjs",
  "estate-worker.mjs",
  "grouping.mjs",
  "perf-views.mjs",
  "tls-ca.mjs",
  "payloads.mjs",
];

const IMPORT_RE = new RegExp(
  `src/serve/(${DELETED_MODULES.map((m) => m.replace(".", "\\.")).join("|")})`,
);

function walkFiles(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) walkFiles(full, out);
    else if (/\.(mjs|js|ps1)$/.test(name)) out.push(full);
  }
  return out;
}

test("all 16 ported JS src/serve/*.mjs modules are deleted", () => {
  const present = DELETED_MODULES.filter((m) => existsSync(join(PLUGIN_ROOT, "src", "serve", m)));
  assert.deepEqual(present, [], `deleted JS dashboard modules must not exist: ${present.join(", ")}`);
});

test("no file in plugins/swarm/{src,scripts,tests} imports a deleted src/serve/*.mjs module", () => {
  const hits = [];
  for (const sub of ["src", "scripts", "tests"]) {
    for (const file of walkFiles(join(PLUGIN_ROOT, sub))) {
      if (file.endsWith("serve-no-js-modules.test.mjs") || file.endsWith("serve-rust-golden.test.mjs")) continue;
      const text = readFileSync(file, "utf8");
      if (IMPORT_RE.test(text)) hits.push(file);
    }
  }
  assert.deepEqual(hits, [], `unexpected imports of deleted src/serve/*.mjs: ${hits.join(", ")}`);
});

test("T7: scripts/serve-model.mjs exposes only the Stage 4 engine seam", () => {
  const src = readFileSync(join(PLUGIN_ROOT, "scripts", "serve-model.mjs"), "utf8");
  assert.ok(!/from\s+["'][^"']*src\/serve\//.test(src), "serve-model.mjs must not import src/serve/*");
  assert.deepEqual([...MODEL_HOST_METHODS].sort(), [
    "aggregate",
    "cost_deps",
    "cost_view",
    "digest_payload",
    "leaf",
    "overall",
    "provider_probe",
    "refresh_run_mirror",
    "report_payload",
    "resolve_run",
    "scores_rows",
    "usage_payload",
  ]);
});
