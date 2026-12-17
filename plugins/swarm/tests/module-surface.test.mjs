// The public surface of the split modules: importers never learn a module was split.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual } from "node:assert/strict";

const SCHEDULER = ["classifyFailure", "launcherSession", "makeDefaultIo", "pickNewestRunning", "runPlan", "runTask", "substituteItems", "substituteTemplates"];
const RESULTS = [
  "anchorPath", "appendRunLog", "displayIdentity", "formatClosing", "formatKeptWorktrees", "formatTokens", "gradeFooter",
  "heartbeatPath", "inferStoredIdentity", "initResultsDir", "keptWorktreesOnDisk", "listLeaves", "mechanicalOf", "normalizeStoredIdentity",
  "readHeartbeat", "readResult", "readSummary", "recordedSessionIds", "recordedSessionRecords", "renderProvenance",
  "renderRoster", "renderRun", "renderStatus", "replacementKey", "resolveStoredRunDir", "resultPath", "stopPath",
  "swapAnchor", "touchHeartbeat", "transcriptPath",
  "truncationLines", "waiverPath", "writeDigestMd", "writeManifestSnapshot", "writeResult", "writeSummary",
];

test("scheduler.mjs exports exactly its pre-split names", async () => {
  deepEqual(Object.keys(await import("../src/scheduler.mjs")).sort(), SCHEDULER);
});

test("results.mjs exports exactly its pre-split names", async () => {
  deepEqual(Object.keys(await import("../src/results.mjs")).sort(), RESULTS);
});
