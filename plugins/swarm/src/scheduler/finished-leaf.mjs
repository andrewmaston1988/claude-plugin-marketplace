// A leaf whose saved result is ok has finished. Running out of usage only
// blocks future dispatches, so it must neither block a resume nor overwrite
// that result, whatever the task key says.
import { readResult } from "../results.mjs";

export const priorOk = (resultsDir, id) => readResult(resultsDir, id)?.ok === true;

// --force means redo cold, so a forced attempt replaces the result as usual.
export const keepPriorOnQuota = ({ prior, st, force }) =>
  !force && prior?.ok === true && (st === "quota" || st === "rate-limited");
