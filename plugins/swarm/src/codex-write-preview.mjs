// Preview-time check: will Codex's own sandbox let this leaf write its declared
// outputDir? In workspace-write the sandbox grants the cwd plus every `--add-dir`
// the runner passes — additionalDirs, the translated writeRoots, and (from runTask,
// at spawn) the outputDir of every writer. A check that read the plan's writeRoots
// alone would miss the spawn-time append and warn about a path Codex actually
// accepts. A read-only sandbox grants nothing, so no root list can cover the path.
import { dirname } from "node:path";
import { codexSandbox } from "./codex.mjs";
import { providerConfig } from "./providers.mjs";
import { isUnderRoot } from "./roots.mjs";
import { hasWriteTools } from "./manifest-task-policy.mjs";

const warning = (id, path) =>
  `codex write: ${id} must write ${path}, outside its writable roots — ask the operator, and offer to add it to the task's writeRoots`;

const readOnlyWarning = (id, path) =>
  `codex write: ${id} must write ${path}, but its sandbox is read-only — it needs workspace-write, which a leaf with write tools gets`;

// The sandbox the dispatch resolves, from the same codexSandbox the invocation
// passes as --sandbox. An unusable sandbox word launches nothing — codexSandbox
// throws and the dispatch refuses — so the preview treats its roots as unknown.
function sandboxFor(task, config) {
  try {
    return codexSandbox(task, { config });
  } catch {
    return undefined;
  }
}

// The directories the spawned Codex process can write in workspace-write, mirroring
// codex.mjs's additionalDirs/writeTargetDirs and runTask's withWriteGuardRoots append.
function writableDirs(task, config) {
  const dirs = [];
  if (typeof task?.cwd === "string" && task.cwd) dirs.push(task.cwd);
  // `||`, as in buildCodexInvocation: a task's own list replaces the configured one.
  const addDirs = task?.additionalDirs || providerConfig(config || {}, "codex").additionalDirs || [];
  for (const dir of Array.isArray(addDirs) ? addDirs : [addDirs]) {
    if (typeof dir === "string" && dir.trim()) dirs.push(dir);
  }
  for (const target of Array.isArray(task?.writeRoots) ? task.writeRoots : []) {
    const path = typeof target?.path === "string" ? target.path.trim() : "";
    if (path) dirs.push(target.kind === "file" ? dirname(path) : path);
  }
  // runTask appends outputDir to the write guard's roots for a task with write tools
  // (never the digest), so Codex receives it as --add-dir. A writable sandbox alone
  // does not: a task made write-capable by its tree, with no write tool, is not added.
  if (task?.outputDir && task?.isDigest !== true && hasWriteTools(task?.allowedTools)) dirs.push(task.outputDir);
  return dirs;
}

/** One line per codex task whose declared outputDir no writable root covers. */
export function codexWriteLines(tasks, config = {}) {
  const lines = [];
  const visit = (task) => {
    if (!task || task.provider !== "codex" || typeof task.outputDir !== "string" || !task.outputDir) return;
    // The invocation's sandbox decides writability: read-only denies every write (the
    // cwd and every --add-dir alike), so the line names the fix instead of the roots.
    const sandbox = sandboxFor(task, config);
    if (sandbox === "read-only") {
      lines.push(readOnlyWarning(task.id, task.outputDir));
      return;
    }
    if (sandbox === undefined || !writableDirs(task, config).some((root) => isUnderRoot(task.outputDir, root))) {
      lines.push(warning(task.id, task.outputDir));
    }
  };
  for (const task of tasks || []) {
    visit(task);
    for (const child of task?.childPlan?.tasks || []) visit(child);
  }
  return lines;
}
