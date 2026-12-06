import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, ok, deepEqual, throws } from "node:assert/strict";
import { rmSync } from "node:fs";
import { ValidationError } from "../src/manifest.mjs";
import { loadManifest } from "./helpers/repo-io.mjs";
import { CFG, writeManifest, tmp, claudeTask } from "./helpers/manifest-fixtures.mjs";

const SCOUT_MANIFEST = { tasks: [claudeTask({ id: "scout", prompt: "search", allowedTools: "Read,mcp__scout__search" })] };

// isolate-home clears WSL_DISTRO_NAME, so each test sets the host it runs as.
function inDistro(value, fn) {
  const prior = process.env.WSL_DISTRO_NAME;
  if (value === undefined) delete process.env.WSL_DISTRO_NAME;
  else process.env.WSL_DISTRO_NAME = value;
  try {
    return fn();
  } finally {
    if (prior === undefined) delete process.env.WSL_DISTRO_NAME;
    else process.env.WSL_DISTRO_NAME = prior;
  }
}

function withDir(manifest, fn) {
  const dir = tmp();
  try {
    writeManifest(dir, manifest);
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("in a distro a Windows path in a prompt warns", () => withDir(
  { tasks: [claudeTask({ id: "read", prompt: "Summarise C:/code/repo/README.md." })] },
  (dir) => {
    const plan = inDistro("my-distro", () => loadManifest("plan.json", CFG, dir, { io: { mcpTools: () => [] } }));
    ok(plan.warnings.some((w) => /Windows path 'C:\/code\/repo\/README.md'/.test(w)), plan.warnings.join("\n"));
  },
));

test("in a distro a check argv is copied as written and its Windows paths warn", () => {
  const check = ["node", "C:/tools/check.mjs", "--config=C:/code/repo/x.json", "{output}"];
  withDir({ tasks: [claudeTask({ id: "read", prompt: "read", check })] }, (dir) => {
    const plan = inDistro("my-distro", () => loadManifest("plan.json", CFG, dir, { io: { mcpTools: () => [] } }));
    deepEqual(plan.tasks[0].check, check);
    ok(plan.warnings.some((w) => /check names Windows path 'C:\/tools\/check.mjs'/.test(w)), plan.warnings.join("\n"));
    ok(plan.warnings.some((w) => /check names Windows path 'C:\/code\/repo\/x.json'/.test(w)), plan.warnings.join("\n"));
  });
});

test("outside a distro a Windows path in a prompt or check does not warn", () => withDir(
  { tasks: [claudeTask({ id: "read", prompt: "Summarise C:/code/repo/README.md.", check: ["node", "C:/tools/check.mjs", "{output}"] })] },
  (dir) => {
    const plan = inDistro(undefined, () => loadManifest("plan.json", CFG, dir, { io: { mcpTools: () => [] } }));
    ok(!(plan.warnings ?? []).some((w) => /Windows path/.test(w)), String(plan.warnings));
  },
));

test("in a distro, a task naming an MCP server this machine lacks is refused", () => withDir(SCOUT_MANIFEST, (dir) => {
  throws(
    () => inDistro("my-distro", () => loadManifest("plan.json", CFG, dir, { io: { mcpTools: () => ["mcp__context7"] } })),
    (e) => e instanceof ValidationError && e.errors.some((m) => /mcp__scout.*not available on this machine \(wsl:my-distro\)/.test(m)),
  );
}));

test("the MCP refusal in a distro points at host windows", () => withDir(SCOUT_MANIFEST, (dir) => {
  throws(
    () => inDistro("my-distro", () => loadManifest("plan.json", CFG, dir, { io: { mcpTools: () => [] } })),
    (e) => e.errors.some((m) => /set "host": "windows" on the manifest/.test(m)),
  );
}));

test("outside a distro the same manifest validates as before", () => withDir(SCOUT_MANIFEST, (dir) => {
  const plan = inDistro(undefined, () => loadManifest("plan.json", CFG, dir, { io: { mcpTools: () => ["mcp__context7"] } }));
  equal(plan.tasks[0].allowedTools, "Read,mcp__scout__search");
}));
