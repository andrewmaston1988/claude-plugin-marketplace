// A codex leaf's first command is usually a batch, and past the model-visible cap codex
// shows the model only its first and last halves — the files it was told to read are
// simply not in it. So the plan is written to part files, each sized to arrive whole,
// and the leaf is told to run one command per call from the start. Paths resolve against
// the cwd the leaf actually RUNS in (its worktree), which is the only cwd its shell has.
import { writeFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { READS_PART_CEILING } from "../leaf-notices.mjs";
import { resolveMustRead, codexCoverable, codexReadPlan, splitReadPlan } from "../coverage.mjs";
import { withEngineMutation } from "../engine-claim-guard.mjs";
import { substituteTemplates } from "./run-task.mjs";

export function writeReadPlan(task, taskCwd, resultsDir, cfg, runner, writeFile = writeFileSync) {
  if (runner !== "codex" || !task.mustRead?.length) return { files: [], omitted: 0 };
  const { required } = resolveMustRead(task.mustRead, {
    cwd: taskCwd,
    substitute: (s) => substituteTemplates(s, resultsDir, cfg.resultInlineCap ?? 4000).prompt,
  });
  const parts = splitReadPlan(codexReadPlan(codexCoverable(required).required));
  const omitted = Math.max(0, parts.length - READS_PART_CEILING);
  const files = parts.slice(0, READS_PART_CEILING).map((lines, i) => {
    const path = join(resultsDir, "results", `${task.id}.reads-${i + 1}.txt`);
    const tmp = `${path}.tmp`;
    withEngineMutation(resultsDir, () => {
      try {
        writeFile(tmp, lines.join("\n") + "\n");
        renameSync(tmp, path);
      } catch (e) {
        try { rmSync(tmp, { force: true }); } catch { /* best effort */ }
        throw e;
      }
    });
    return path;
  });
  return { files, omitted };
}
