// SIGTERM handling for a WSL service engine: the stop signal is a file beside the run's
// results directory, not a signal to the engine itself.
import { writeFileSync } from "node:fs";
import { stopPath } from "../results.mjs";

/** The engine's "where my output went" line. Shared with the exec request handler. */
export const RESULTS_DIR_LINE = /^resultsDir: (.+)$/;
/** How often the stop file is rewritten while a terminated run is still streaming. */
export const STOP_REWRITE_MS = 2000;

/**
 * On SIGTERM, writes the stop file for the engine's `resultsDir:` and rewrites it every `STOP_REWRITE_MS`, since
 * the engine clears it once at start; the engine is never killed. Returns the stdout-line handler; its `end()`
 * stops all later writes, so a resume into the same directory is not stopped by this one.
 */
export function stopRunOnSigterm(proc = process, onError = () => {}, timer = setInterval) {
  let resultsDir = null;
  let terminated = false;
  let rewriting = null;
  let ended = false;
  const failed = new Set();
  const write = () => {
    if (ended) return;
    try {
      writeFileSync(stopPath(resultsDir), "");
    } catch (e) {
      if (failed.has(e.code)) return;
      failed.add(e.code);
      onError(e);
    }
  };
  const stop = () => {
    if (!terminated || resultsDir === null || ended) return;
    write();
    if (rewriting) return;
    rewriting = timer(write, STOP_REWRITE_MS);
    rewriting.unref();
  };
  proc.once("SIGTERM", () => {
    terminated = true;
    stop();
  });
  const onLine = (line) => {
    const dir = resultsDir === null ? RESULTS_DIR_LINE.exec(line)?.[1] : undefined;
    if (!dir) return;
    resultsDir = dir;
    stop();
  };
  onLine.end = () => {
    ended = true;
    if (rewriting) clearInterval(rewriting);
  };
  return onLine;
}
