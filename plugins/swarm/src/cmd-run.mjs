// `swarm run` and its engine-claim preflight. The preflight lives with the run: refusing a
// second engine on a resultsDir and claiming it are one concern, and `ask` imports the
// preflight from here because it takes the same claim. The argv→ref prelude (`parseArgsFlag`,
// `resolveManifestRef`, `usageHeadroom`) stays in swarm.mjs, shared with `models`, so it is
// injected at the dispatch site rather than duplicated here.
import { join } from "node:path";
import { existsSync, writeFileSync } from "node:fs";
import { getConfig, swarmHome, enginePath } from "./config.mjs";
import { costOfFor } from "./run-cost.mjs";
import { runPlan, makeDefaultIo } from "./scheduler.mjs";
import { loadCorpus, estimateRun, inputBytesOf } from "./estimate.mjs";
import { formatClosing, readResult, writeDigestMd, readHeartbeat } from "./results.mjs";
import { runLiveness } from "./runlog.mjs";
import { claimEngine, lockRefusal, migrationLockLive, migrationRefusal, releaseEngine, startLeaseRefresher, verifyEngineClaim } from "./engine-lock.mjs";
import { readRoots } from "./worktree.mjs";
import { rollbackClaimDirs } from "./empty-chain.mjs";
import { bindEngineClaim, unbindEngineClaim } from "./engine-claim-guard.mjs";
import { getFlag } from "./flags.mjs";
import { validatePlan } from "./validate-plan.mjs";
import { issueToken, consumeToken, confirmLine, validationKey } from "./validated.mjs";
import { out, err } from "./ui.mjs";
import { ITEM_TEMPLATE_RE } from "./manifest-relations.mjs";

// A second engine on the same resultsDir resumes each leaf's recorded session
// alongside the first — two processes driving one Claude session. Only a real
// heartbeat file makes a dir "live"; a brand-new or never-run dir has none, and
// runLiveness alone can't tell that apart from a genuinely alive engine.
export function refuseLiveEngine(dir, cfg, verb) {
  const hb = readHeartbeat(dir);
  if (!hb) return false;
  const heartbeatMs = Math.max(50, (cfg.heartbeatSecs ?? 15) * 1000);
  const live = runLiveness(dir, { heartbeatMs });
  if (live.finishedMs == null && live.stoppedMs == null && live.abortedMs == null) {
    err(`swarm: ${lockRefusal(dir, hb.pid, verb)}`);
    return true;
  }
  return false;
}

// Both entry points consult the mover's lease twice: once before a resultsDir exists,
// with no directory created, and again after `claimEngine` returns. The second check is
// the one that closes the race — the mover claims `.migrate.lock` before it scans engine
// claims, and this process claims its engine before re-reading the lock, so whichever
// lock is taken second sees the first and yields.
function migrationLive(heartbeatMs) {
  return migrationLockLive(swarmHome(), { heartbeatMs });
}

function refuseMigration() {
  err(`swarm: ${migrationRefusal(swarmHome(), "no run can start")}`);
}

/** `--redo a,b` (repeatable): leaf ids to re-run cold, or null after printing why not. */
export function parseRedo(rest, plan, force) {
  const ids = rest.flatMap((a, i) => (a === "--redo" ? String(rest[i + 1] ?? "").split(",") : [])).map((s) => s.trim()).filter(Boolean);
  if (rest.includes("--redo") && !ids.length) { err("swarm: --redo needs leaf ids, e.g. --redo find-correctness,verify-correctness"); return null; }
  if (ids.length && force) { err("swarm: --redo and --force contradict each other — --force already redoes every leaf"); return null; }
  const known = new Set(plan.tasks.map((t) => t.id));
  const unknown = ids.filter((id) => !known.has(id));
  if (unknown.length) { err(`swarm: --redo names no such task: ${unknown.join(", ")} — this manifest has: ${[...known].join(", ")}`); return null; }
  return new Set(ids);
}

export async function cmdRun(rest, { parseArgsFlag, resolveManifestRef, usageHeadroom, writeRosterErrors }) {
  const cfg = getConfig();
  const heartbeatMs = Math.max(50, (cfg.heartbeatSecs ?? 15) * 1000);
  // Before validatePlan computes — and `claimEngine` later creates — the resultsDir:
  // no run may cross into a home the mover is renaming.
  if (migrationLive(heartbeatMs)) {
    refuseMigration();
    return 1;
  }
  const force = rest.includes("--force");
  const wantConfirm = rest.includes("--confirm");
  const token = getFlag("confirm", rest);
  // Preview and confirm share one path so a seat or changedFinished refusal
  // cannot be skipped by presenting a token. Token check waits until this passes.
  const prelude = { parseArgsFlag, resolveManifestRef, usageHeadroom, writeRosterErrors };
  const validated = await validatePlan(rest, { ...prelude, quiet: wantConfirm });
  if (validated.code !== 0) return validated.code;
  const { plan, args } = validated;
  const key = process.env.SWARM_CONFIRM_KEY ?? validationKey(plan.manifestFiles, args);
  if (!wantConfirm) {
    out(confirmLine(rest[0], args, issueToken(key)));
    return 0;
  }
  // The WSL service consumes against the original bytes; the engine is told it already matched.
  const confirmed = process.env.SWARM_CONFIRMED === "1" || consumeToken(key, token);
  if (!confirmed) {
    const reprint = await validatePlan(rest, { ...prelude, quiet: false });
    if (reprint.code !== 0) return reprint.code;
    out(confirmLine(rest[0], reprint.args, issueToken(key)));
    return 1;
  }
  // Shared by the end-of-run status and the scheduler's single-shot cost warn.
  const { createNotifier } = await import("./notify.mjs");
  const notify = createNotifier({ notifyCmd: cfg.notifyCmd });
  // Engine-side, so it holds on hosts the hook gates never reach. Both refusals below
  // are synchronous reads that return before the claim, which is what keeps a refused
  // run from creating its run dir: only `claimEngine` may do that.
  const redo = parseRedo(rest, plan, force);
  if (redo === null) return 1;
  if (refuseLiveEngine(plan.resultsDir, cfg, "re-running")) return 1;
  const barrierDir = process.env.SWARM_TEST_ENGINE_BARRIER_DIR;
  if (barrierDir) {
    writeFileSync(join(barrierDir, `${process.pid}.ready`), "ready\n");
    const release = join(barrierDir, "release");
    const deadline = Date.now() + 60_000;
    while (!existsSync(release)) {
      if (Date.now() > deadline) {
        throw new Error(`engine barrier timed out after 60000 ms waiting for ${release} (SWARM_TEST_ENGINE_BARRIER_DIR=${barrierDir})`);
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  // The claim owns everything expensive that follows: the estimate's corpus walk, the
  // preflights and runPlan's startup all sit inside it, and the heartbeat is written at
  // the very end of that startup — exactly the window a second `swarm run` used to slip
  // into. The test-only barrier above is the one await between the checks and the claim;
  // without SWARM_TEST_ENGINE_BARRIER_DIR there is none, so no race can land there.
  const claimed = claimEngine(plan.resultsDir, { heartbeatMs });
  if (!claimed.ok) {
    err(`swarm: ${lockRefusal(plan.resultsDir, claimed.pid, "re-running", { orphanPath: claimed.orphanPath })}`);
    return 1;
  }
  // The handle is the entry point's authority: every guarded results write re-checks it,
  // and `releaseEngine` unlinks only while the canonical path still holds this inode and
  // line. It is kept through the post-`runPlan` digest rewrite — the run's last write —
  // and released in the `finally` below.
  const claim = claimed.claim;
  let refresher = null;
  let bound = false;
  let r;
  let gradeable;
  let replayed = false;
  let strandedRecords = 0;
  let sweepFailed = false;
  try {
    // The mover may have claimed `.migrate.lock` after the pre-check and before this
    // claim. `claimEngine` just mkdir'd the run dir, so a refusal must undo that too.
    if (migrationLive(heartbeatMs)) {
      refuseMigration();
      return 1;
    }
    bindEngineClaim(plan.resultsDir, claim, verifyEngineClaim);
    bound = true;
    // The scheduler's heartbeat stops before finalization; this keeps the claim's own
    // mtime fresh so a foreign liveness probe cannot take a finalizing engine for dead.
    refresher = startLeaseRefresher(claim, { heartbeatMs });

    // Size top-level and child-plan leaves once at plan time; prompts expanded at
    // runtime from a dependency result or a forEach item stay unstamped. The
    // estimate and the summary row then record the same figure.
    const stamp = (t) => {
      const bytes = inputBytesOf(t);
      if (bytes > 0) t.inputBytes = bytes;
    };
    const runtimeExpanded = (t) =>
      /\{\{(?:result|resultPath):/.test(String(t.prompt ?? "")) ||
      ITEM_TEMPLATE_RE.test(String(t.prompt ?? ""));
    for (const t of plan.tasks) {
      for (const leaf of t.childPlan ? t.childPlan.tasks : [t]) {
        if (!runtimeExpanded(leaf)) stamp(leaf);
      }
    }
    // History lives under the old runs/ root until the migration moves it, and under
    // output/ after; the estimate must read the one estate, not one root.
    plan.estimate = estimateRun(plan.tasks, plan.digest, loadCorpus(readRoots(swarmHome())));

    // Ground truth, up front: a session that has to reconstruct the run directory
    // gets it wrong (the default is <stem>-1, and --force reuses it rather than
    // minting <stem>-2). Print the path and the exact watch command so the string
    // handed to the operator is copied, never remembered.
    out(`resultsDir: ${plan.resultsDir}`);
    out(`watch:      node ${enginePath()} status ${plan.resultsDir} --watch`);

    const io = makeDefaultIo();
    io.notify = (status) => { notify(status); };
    r = await runPlan(plan, cfg, io, { force, redo, claim });

    // A cache replay IS a success: the results are valid and the resume workflow
    // depends on it, so the exit code stays 0 and the caching is untouched. What must
    // change is the WORDING — "finished clean" plus a bare digest path let a session
    // skim the tail and report a no-op as a completed fresh round. The digest it
    // points at predates this invocation; say so.
    const live = r.summary.tasks.filter((t) => t.id !== "__digest");
    replayed = live.length > 0 && live.every((t) => t.state === "skipped");
    if (replayed) {
      out(`NOTHING RE-EXECUTED — all ${live.length} task(s) replayed from cache in ${plan.resultsDir}.`);
      out("The digest below is from the PREVIOUS run, not this invocation — nothing about it is new.");
      out("To re-execute this manifest: --force (same resultsDir; results are overwritten).");
    }

    // Grading is opt-in (grading.enabled): off, nothing asks and the store is never
    // read; `grade`/`perf` still work when called. On, the closing block and the
    // digest footer share one rule — the run still has no store rows.
    if (cfg.grading?.enabled === true) {
      // One explicit home for the store and both candidate-side helpers: the store's rows
      // are keyed through it, so a dropped argument on either side would key this run's
      // output/ dir by full path and prompt an already-graded run again.
      const home = swarmHome();
      const { runGradeable } = await import("./grade-nudge.mjs");
      const { readRows, scoresPath, gradedRunKeys } = await import("./scores.mjs");
      const graded = gradedRunKeys(readRows(scoresPath({ ...process.env, SWARM_HOME: home })), { home });
      gradeable = runGradeable(plan.resultsDir, { cfg, graded, home });
    }
    // Rewritten from the digest leaf's stored output, never the file on disk, so a
    // replay carries one footer, never two; a graded replay drops it. This is the last
    // results write the entry point owns, so the claim is held through it.
    if (r.digestPath) {
      const body = readResult(plan.resultsDir, "__digest")?.output;
      if (body) writeDigestMd(plan.resultsDir, body, gradeable);
    }
    strandedRecords = r.strandedRecords ?? 0;
    sweepFailed = Boolean(r.sweepFailed);
  } finally {
    // Stop the refresher before the release so a released or re-claimed path is never
    // refreshed by a stale worker, then release by handle: a displaced engine cannot
    // unlink a successor's claim.
    refresher?.stop();
    if (bound) unbindEngineClaim(plan.resultsDir);
    releaseEngine(plan.resultsDir, claim);
    // Nothing was bound: this is the post-claim migration refusal, and the run dir the
    // claim created must not survive as an empty skeleton.
    if (!bound) rollbackClaimDirs(plan.resultsDir, { home: swarmHome(), created: claimed.created });
  }

  if (strandedRecords) {
    err(`swarm: ${strandedRecords} dead tree record${strandedRecords === 1 ? "" : "s"} in ${plan.resultsDir} could not be removed while another writer held the fence — the next run will retry automatically.`);
  }
  if (sweepFailed) {
    err(`swarm: dead tree record sweep in ${plan.resultsDir} failed — see run.log; the next run will retry automatically.`);
  }
  out(formatClosing({
    digestPath: r.digestPath,
    reportPath: r.reportPath,
    reportMissing: r.reportMissing,
    pagesError: r.pagesError,
    digestFailed: r.digestFailed,
    summaryPath: r.summaryPath,
    totalTokens: r.summary.totalTokens,
    worktreesKept: r.worktreesKept,
    truncations: r.summary.truncations,
    refutations: r.summary.refutations,
    coverageGaps: r.summary.coverageGaps,
    estimate: plan.estimate,
    resultsDir: plan.resultsDir,
    engine: enginePath(),
    gradeable,
    memoryParks: r.memoryParks,
    costText: costOfFor(cfg)(r.summary.tasks),
  }));

  const bad = r.summary.tasks.filter((t) => !["ok", "skipped"].includes(t.state) && t.id !== "__digest");
  await notify(
    bad.length ? `swarm run finished with ${bad.length} failed/blocked`
      : replayed ? "swarm run finished — cache replay, nothing re-executed"
        : "swarm run finished clean",
    { digest: r.digestPath || "", ...(r.reportPath && { report: r.reportPath }), summary: r.summaryPath || "" },
  );
  if (bad.length) {
    out(`FAILED tasks: ${bad.map((t) => `${t.id} [${t.state}]`).join(", ")}`);
    const quotaBad = bad.filter((t) => t.state === "quota");
    if (quotaBad.length) {
      const results = quotaBad.map((t) => readResult(plan.resultsDir, t.id));
      // The summary row carries the provider for every normalized manifest task, a
      // pre-failed leaf included — it writes no result. The result file is the fallback
      // for hand-built plans, which carry no durable identity.
      const providerOf = (t, i) => t.provider || results[i]?.provider || null;
      const providerList = [...new Set(quotaBad.map(providerOf).filter(Boolean))];
      const providers = providerList.join(", ") || "provider";
      // Each provider's meter resets on its own clock, so a reset is shown beside the
      // provider it belongs to and never beside one it does not.
      const resets = new Map();
      quotaBad.forEach((t, i) => {
        const provider = providerOf(t, i);
        const reset = results[i]?.quotaResetsAt;
        if (provider && reset && !resets.has(provider)) resets.set(provider, reset);
      });
      // quotaResetsAt is either a real ISO instant (parseQuotaReset's epoch path) or a
      // human-text fragment like "3pm" — format the former, pass the latter through.
      const { formatResetTime } = await import("./usage.mjs");
      const shown = [...resets].map(([provider, reset]) => {
        const text = formatResetTime(reset) ?? reset;
        return providerList.length > 1 ? `${text} (${provider})` : text;
      }).join(", ");
      out(`quota: ${quotaBad.length} leaf(s) blocked by ${providers} usage limits${shown ? ` — re-run after ${shown}` : ""}`);
    }
    out("resume: re-run the same command — ok results are skipped, failed/blocked work re-executes.");
    return 1;
  }
  // A digest failure alone never blocks result availability — the run is done;
  // the session falls back to summary.json + selective raw reads.
  if (r.summary.stopped) return 1;
  return 0;
}
