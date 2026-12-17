// The one writer of run.log. Apart from results.mjs so a caller that only records an
// event does not pull the reporting graph — and its provider-registry import cycle — in.
// The write is fenced by the caller's bound engine claim like every other results
// mutation: a displaced engine's next log line throws `EngineClaimLost` instead of
// landing under a successor's claim.
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { withEngineMutation } from "./engine-claim-guard.mjs";

export function appendRunLog(dir, obj) {
  withEngineMutation(dir, () => {
    appendFileSync(join(dir, "run.log"), JSON.stringify(obj) + "\n");
  });
}
