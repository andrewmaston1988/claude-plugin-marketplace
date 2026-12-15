// A writer's deliverable is its commits: a merge takes the branch ref, so edits still
// sitting in the tree are dropped without a word. This gate is the leaf contract's
// git-state member — one corrective turn in the leaf's own session, then a failure.
import { reaskLeaf } from "./leaf-contract.mjs";
import { holdsEditTools, runnerCanEdit } from "../manifest-task-policy.mjs";
import { codexSandbox } from "../codex.mjs";

export const UNCOMMITTED_WORK = "UNCOMMITTED_WORK";

// Whether the leaf can edit files by its own runner's mechanism — the one place the
// provider rule lives. Codex edits through apply_patch and its shell, so its sandbox
// decides (a Bash-only Codex leaf under workspace-write IS an editor); a Claude leaf
// edits through its Edit/Write/NotebookEdit tools, and Bash alone does not count.
export function canEditFiles(task, runner, cfg, registry) {
  const own = runnerCanEdit(task, registry); // a runner that states its own answer (Cursor) wins
  if (own !== undefined) return own;
  if (runner !== "codex") return holdsEditTools(task.allowedTools);
  try {
    return codexSandbox(task, { config: cfg }) === "workspace-write";
  } catch {
    return false; // an unusable sandbox word never dispatched: the leaf did not run
  }
}

// `files: null` is a status git could not answer. It counts as dirty: passing a leaf
// on an unanswered question is how its edits get lost.
const unmeasured = (u) => u?.files === null;
const isDirty = (collected) => unmeasured(collected.uncommitted) || collected.uncommitted?.files > 0;
const reverted = (before, after) => before?.files > 0 && after?.files === 0 && after?.commitsAhead === 0;
// A first status that could not be measured proves nothing about the tree, so a re-ask that
// ends clean with nothing committed is an unverified transition, not a proven revert: the
// work may have been stashed or committed elsewhere. Passed through, it would read as done.
const unverified = (before, after) => unmeasured(before) && after?.files === 0 && after?.commitsAhead === 0;
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

// The run.log note on the failed state line. An ending an unmeasurable status left unverified
// must not read as a definite revert, so a gate failure carries its own verdict over it.
export const uncommittedNote = (u) =>
  unmeasured(u) ? "uncommitted: tree could not be measured"
    : u.files === 0 && u.commitsAhead === 0 ? "reverted: no commit"
    : `uncommitted: ${plural(u.files, "file")}`;
export const gateNote = (r) => (r.unverifiedRevert ? "unverified: no commit" : uncommittedNote(r.uncommitted));

// `taskIds` is the whole tree group: only its final link is judged, but the tree is
// shared, so the leaf is told whose edits it is answering for.
function commitAsk(u, taskIds) {
  const shared = taskIds?.length > 1 ? ` (a tree shared by ${taskIds.join(", ")})` : "";
  const state = unmeasured(u)
    ? `Your tree${shared} could not be measured — git status failed there.`
    : `${u.files} file${u.files === 1 ? " is" : "s are"} uncommitted in your tree${shared}.`;
  return `${state} Commit your work, then end your turn.`;
}

// `collect` is the worktree's own, once per group, and may remove a clean tree — so
// this owns the call and hands the final measurement back. An `ok` result keeps the
// leaf's ORIGINAL output: the re-ask is housekeeping, and its reply ("committed")
// would otherwise replace the answer the contract already validated.
//
// Only a leaf that can edit files is judged (`canEditFiles`). A Claude Bash-only leaf
// (reviewer, verifier) authors nothing, so its tree is handed back as it always was.
export async function enforceCommitted(task, r, collect, taskIds, deps) {
  let collected = collect();
  if (!canEditFiles(task, deps.runner, deps.cfg, deps.runtime?.providerRegistry)) {
    const { uncommitted, ...rest } = collected;
    return { r, collected: rest };
  }
  if (!r.ok || !isDirty(collected)) return { r, collected };

  let cur = r;
  let wasReverted = false;
  let wasUnverified = false;
  if (r.sessionId) {
    const asked = await reaskLeaf(task, r, commitAsk(collected.uncommitted, taskIds), {
      ...deps, log: { attempt: 1, reason: "uncommitted", files: collected.uncommitted.files },
    });
    cur = asked.combined;
    const before = collected.uncommitted;
    collected = collect();
    // Clean with nothing committed means the edits were reverted, not kept: the work is gone.
    wasReverted = reverted(before, collected.uncommitted);
    // A clean ending an unmeasurable status could not measure is unverified, not a proven
    // revert: the work may be stashed or committed elsewhere, so it is failed either way.
    wasUnverified = !wasReverted && unverified(before, collected.uncommitted);
    if (!isDirty(collected) && !wasReverted && !wasUnverified) return { r: cur, collected };
  }

  const { files, commitsAhead } = collected.uncommitted;
  const group = taskIds?.length > 1 ? ` [tasks: ${taskIds.join(", ")}]` : "";
  const what = wasReverted
    ? `every edit in ${collected.branch} was reverted, leaving no commit`
    : wasUnverified
    ? `the tree in ${collected.branch} ended clean with no commit (${plural(commitsAhead, "commit")} ahead) after a status that could not be measured`
    : unmeasured(collected.uncommitted)
    ? `the tree in ${collected.branch} could not be measured (git status failed)`
    : `${plural(files, "file")} left uncommitted in ${collected.branch} (${plural(commitsAhead, "commit")} ahead)`;
  return {
    r: {
      ...cur, ok: false, errorCode: UNCOMMITTED_WORK, uncommitted: collected.uncommitted,
      ...(wasUnverified && { unverifiedRevert: true }),
      // What a re-run resumes from, the same way a schema failure keeps its own output.
      rawOutput: r.output,
      output: `${UNCOMMITTED_WORK}: ${what}${r.sessionId ? " after one commit re-ask" : ""}${group}. ` +
        (wasReverted || wasUnverified ? "Re-running resumes the leaf to redo and commit its edits." : "The tree is kept; re-running resumes the leaf there to commit."),
    },
    collected,
  };
}
