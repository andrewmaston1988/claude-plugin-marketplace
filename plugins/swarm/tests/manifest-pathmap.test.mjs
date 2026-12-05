import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, ok, deepEqual, match, throws } from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ValidationError, effectivePlanDoc } from "../src/manifest.mjs";
import { mapCheckArgv, mapMustReadPaths } from "../src/manifest-must-read.mjs";
import { loadManifest } from "./helpers/repo-io.mjs";
import { CFG, writeManifest, tmp, claudeTask } from "./helpers/manifest-fixtures.mjs";

const MAP = JSON.stringify({ entries: [{ logical: "C:/code/repo", physical: "/home/u/code/repo" }] });
const SNAPSHOT = "/home/u/.swarm-service/snapshots/ab12cd34/repo";
const SNAPSHOT_MAP = JSON.stringify({ entries: [{ logical: "C:/code/repo", physical: "/home/u/code/repo", head: "a".repeat(40), snapshot: SNAPSHOT }] });
const CLONE_CFG = { ...CFG, providers: { claude: { enabled: true, allowedRoots: ["/home/u/code", "C:/code", tmpdir()] } } };
const CLONE_IO = { repoToplevel: () => "/home/u/code/repo", mcpTools: () => [] };
const SCOUT_MANIFEST = { tasks: [claudeTask({ id: "scout", prompt: "search", allowedTools: "Read,mcp__scout__search" })] };
const BASELINE_MANIFEST = {
  resultsDir: "out",
  tasks: [
    { id: "scan", prompt: "look at README.md", provider: "claude", model: "claude-haiku-4-5-20251001", cwd: "src", outputDir: "out/scan" },
    { id: "join", prompt: "combine {{result:scan}}", provider: "claude", model: "claude-haiku-4-5-20251001", after: ["scan"], mustRead: ["README.md"] },
  ],
};

function withPathMap(value, fn) {
  const prior = process.env.SWARM_PATH_MAP;
  if (value === undefined) delete process.env.SWARM_PATH_MAP;
  else process.env.SWARM_PATH_MAP = value;
  try {
    return fn();
  } finally {
    if (prior === undefined) delete process.env.SWARM_PATH_MAP;
    else process.env.SWARM_PATH_MAP = prior;
  }
}

function baselinePlanDoc(dir) {
  return {
    resultsDir: join(dir, "out"),
    cwd: dir,
    tasks: [
      { id: "scan", model: "claude-haiku-4-5-20251001", prompt: "look at README.md", provider: "claude", effort: "medium", allowedTools: "Read,Grep,Glob,Skill", outputDir: join(dir, "out", "scan") },
      { id: "join", model: "claude-haiku-4-5-20251001", prompt: "combine {{result:scan}}", provider: "claude", effort: "medium", allowedTools: "Read,Grep,Glob,Skill", after: ["scan"], mustRead: ["README.md"] },
    ],
  };
}

test("a run under a mapped clone is filed under the logical repo", () => {
  const dir = tmp();
  try {
    writeManifest(dir, { tasks: [claudeTask({ id: "a", prompt: "look" })] });
    const plan = withPathMap(MAP, () => loadManifest("plan.json", CLONE_CFG, dir, { io: CLONE_IO }));
    match(plan.resultsDir, /runs[\\/]C--code-repo[\\/]/);
    equal(plan.repoToplevel, "C:/code/repo");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Windows-spelled cwd and outputDir resolve to physical paths", () => {
  const dir = tmp();
  try {
    writeManifest(dir, { tasks: [claudeTask({ id: "write-out", prompt: "write", cwd: "C:/code/repo/src", outputDir: "C:\\code\\repo\\out" })] });
    const plan = withPathMap(MAP, () => loadManifest("plan.json", CLONE_CFG, dir, { io: CLONE_IO }));
    const task = plan.tasks.find((t) => t.id === "write-out");
    equal(task.cwd, "/home/u/code/repo/src");
    equal(task.outputDir, "/home/u/code/repo/out");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a Windows path in a prompt warns under a path map", () => {
  const dir = tmp();
  try {
    writeManifest(dir, { tasks: [claudeTask({ id: "read", prompt: "Summarise C:/code/repo/README.md." })] });
    const plan = withPathMap(MAP, () => loadManifest("plan.json", CLONE_CFG, dir, { io: CLONE_IO }));
    ok(plan.warnings.some((w) => /Windows path 'C:\/code\/repo\/README.md'/.test(w)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a Windows mustRead path under a map names the physical file", () => {
  const dir = tmp();
  try {
    writeManifest(dir, { tasks: [claudeTask({ id: "read", prompt: "read them", mustRead: ["C:/code/repo/README.md", "src/a.mjs"] })] });
    const plan = withPathMap(MAP, () => loadManifest("plan.json", CLONE_CFG, dir, { io: CLONE_IO }));
    deepEqual(plan.tasks[0].mustRead, ["/home/u/code/repo/README.md", "src/a.mjs"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a reader's mustRead path under a snapshotted repo names the file in the snapshot", () => {
  const dir = tmp();
  try {
    writeManifest(dir, { tasks: [claudeTask({ id: "read", prompt: "read them", mustRead: ["C:/code/x/README.md", "C:/code/repo/a.md", { path: "C:\\code\\repo\\b.md", lines: [[1, 5]] }, { index: "C:/code/repo/idx.md" }, "src/a.mjs"] })] });
    const plan = withPathMap(SNAPSHOT_MAP, () => loadManifest("plan.json", CLONE_CFG, dir, { io: CLONE_IO }));
    deepEqual(plan.tasks[0].mustRead, [
      "/mnt/c/code/x/README.md",
      `${SNAPSHOT}/a.md`,
      { path: `${SNAPSHOT}/b.md`, lines: [[1, 5]] },
      { index: `${SNAPSHOT}/idx.md` },
      "src/a.mjs",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a task with a tree keeps mustRead paths in the physical clone", () => {
  const map = JSON.parse(SNAPSHOT_MAP).entries;
  deepEqual(mapMustReadPaths(["C:/code/repo/a.md"], map, { hasTree: true }), ["/home/u/code/repo/a.md"]);
  deepEqual(mapMustReadPaths(["C:/code/repo/a.md"], map), ["/home/u/code/repo/a.md"]);
  deepEqual(mapMustReadPaths(["C:/code/repo/a.md"], map, { hasTree: false }), [`${SNAPSHOT}/a.md`]);
});

test("a check argv's Windows paths are mapped as mustRead paths are, and a path inside an argument warns", () => {
  const dir = tmp();
  try {
    const check = ["node", "C:/tools/check.mjs", "C:/code/repo/rules.json", "--config=C:/code/repo/x.json", "{output}"];
    writeManifest(dir, { tasks: [claudeTask({ id: "read", prompt: "read", check })] });
    const plan = withPathMap(SNAPSHOT_MAP, () => loadManifest("plan.json", CLONE_CFG, dir, { io: CLONE_IO }));
    deepEqual(plan.tasks[0].check, ["node", "/mnt/c/tools/check.mjs", `${SNAPSHOT}/rules.json`, "--config=C:/code/repo/x.json", "{output}"]);
    ok(plan.warnings.some((w) => /check names Windows path 'C:\/code\/repo\/x.json' inside an argument/.test(w)), plan.warnings.join("\n"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("off a map a check argv is copied as written", () => {
  const check = ["node", "C:/tools/check.mjs"];
  const mapped = mapCheckArgv(check, null);
  deepEqual(mapped, check);
  ok(mapped !== check);
  deepEqual(mapCheckArgv(["C:/code/repo/a.mjs"], JSON.parse(SNAPSHOT_MAP).entries, { hasTree: true }), ["/home/u/code/repo/a.mjs"]);
});

test("without SWARM_PATH_MAP the plan is unchanged", () => {
  const dir = tmp();
  try {
    writeManifest(dir, BASELINE_MANIFEST);
    const plan = withPathMap(undefined, () => loadManifest("plan.json", CFG, dir));
    deepEqual(effectivePlanDoc(plan), baselinePlanDoc(dir));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const readableIn = (dir) => (logical) => join(dir, logical.slice("C:/code/repo/".length));

test("a mapped manifest is read from the requester's logical file", () => {
  const logicalDir = tmp();
  try {
    writeManifest(logicalDir, { goal: "fresh", tasks: [claudeTask({ id: "fresh", prompt: "look" })] });
    const plan = withPathMap(MAP, () => loadManifest("/home/u/code/repo/plan.json", CLONE_CFG, "/home/u/code/repo", { io: CLONE_IO, readable: readableIn(logicalDir) }));
    equal(plan.goal, "fresh");
    deepEqual(plan.tasks.map((t) => t.id), ["fresh"]);
    equal(plan.path, "/home/u/code/repo/plan.json");
    equal(plan.repoToplevel, "C:/code/repo");
  } finally {
    rmSync(logicalDir, { recursive: true, force: true });
  }
});

test("a mapped child manifest is read from the requester's logical file", () => {
  const logicalDir = tmp();
  try {
    writeManifest(logicalDir, { tasks: [{ id: "sub", manifest: "/home/u/code/repo/child.json" }] });
    writeManifest(logicalDir, { tasks: [claudeTask({ id: "inner", prompt: "look" })] }, "child.json");
    const plan = withPathMap(MAP, () => loadManifest("/home/u/code/repo/plan.json", CLONE_CFG, "/home/u/code/repo", { io: CLONE_IO, readable: readableIn(logicalDir) }));
    deepEqual(plan.tasks.find((t) => t.id === "sub").childPlan.tasks.map((t) => t.id), ["inner"]);
    deepEqual(plan.manifestFiles, [join(logicalDir, "plan.json"), join(logicalDir, "child.json")]);
  } finally {
    rmSync(logicalDir, { recursive: true, force: true });
  }
});

test("under a map, manifestFiles names the logical files read, top-level and child", () => {
  const logicalDir = tmp();
  try {
    writeManifest(logicalDir, { tasks: [{ id: "sub", manifest: "/home/u/code/repo/child.json" }] });
    writeManifest(logicalDir, { tasks: [claudeTask({ id: "inner", prompt: "look" })] }, "child.json");
    const plan = withPathMap(MAP, () => loadManifest("/home/u/code/repo/plan.json", CLONE_CFG, "/home/u/code/repo", { io: CLONE_IO, readable: readableIn(logicalDir) }));
    deepEqual(plan.manifestFiles, [join(logicalDir, "plan.json"), join(logicalDir, "child.json")]);
  } finally {
    rmSync(logicalDir, { recursive: true, force: true });
  }
});

test("off the map manifestFiles names the files in place", () => {
  const dir = tmp();
  try {
    writeManifest(dir, { tasks: [{ id: "sub", manifest: "child.json" }] });
    writeManifest(dir, { tasks: [claudeTask({ id: "inner", prompt: "look" })] }, "child.json");
    const plan = withPathMap(undefined, () => loadManifest("plan.json", CFG, dir));
    deepEqual(plan.manifestFiles, [join(dir, "plan.json"), join(dir, "child.json")]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("off the map a manifest is read in place and the translation is never asked", () => {
  const dir = tmp();
  try {
    writeManifest(dir, { goal: "in place", tasks: [claudeTask({ id: "a", prompt: "look" })] });
    const readable = () => { throw new Error("readable must not be called"); };
    equal(withPathMap(undefined, () => loadManifest("plan.json", CFG, dir, { readable })).goal, "in place");
    equal(withPathMap(MAP, () => loadManifest("plan.json", CLONE_CFG, dir, { io: CLONE_IO, readable })).goal, "in place");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("under a map, a task naming an MCP server this machine lacks is refused", () => {
  const dir = tmp();
  try {
    writeManifest(dir, SCOUT_MANIFEST);
    throws(
      () => withPathMap(MAP, () => loadManifest("plan.json", CLONE_CFG, dir, { io: { ...CLONE_IO, mcpTools: () => ["mcp__context7"] } })),
      (e) => e instanceof ValidationError && e.errors.some((m) => /mcp__scout.*not available on this machine/.test(m)),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the MCP refusal under a map points at host windows", () => {
  const dir = tmp();
  try {
    writeManifest(dir, SCOUT_MANIFEST);
    throws(
      () => withPathMap(MAP, () => loadManifest("plan.json", CLONE_CFG, dir, { io: { ...CLONE_IO, mcpTools: () => [] } })),
      (e) => e.errors.some((m) => /set "host": "windows" on the manifest/.test(m)),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("without a map the same manifest validates as before", () => {
  const dir = tmp();
  try {
    writeManifest(dir, SCOUT_MANIFEST);
    const plan = withPathMap(undefined, () => loadManifest("plan.json", CFG, dir, { io: { mcpTools: () => ["mcp__context7"] } }));
    equal(plan.tasks[0].allowedTools, "Read,mcp__scout__search");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
