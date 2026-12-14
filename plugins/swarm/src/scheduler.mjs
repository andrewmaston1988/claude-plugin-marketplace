import { existsSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { basename } from "node:path";
import { renderRunPages } from "./md_to_html.mjs";
import {
  buildDigestTask, DIGEST_ID,
  reportPath as digestReportPath,
} from "./digest.mjs";
import { effectivePlanDoc, resolveWorktreeName, isAgentless } from "./manifest.mjs";
import {
  initResultsDir, resultPath, readResult, writeSummary, readSummary,
  writeManifestSnapshot, writeDigestMd, appendRunLog,
  renderProvenance, stopPath, recordedSessionRecords,
} from "./results.mjs";
import { formatEstimate } from "./estimate.mjs";
import { cacheHit, cachedClosure, dependentsClosure } from "./task-key.mjs";
import { childId } from "./leaf-ids.mjs";
import { addTokens, emptyTokens } from "./stream.mjs";
import { defaultProviderRegistry } from "./default-providers.mjs";
import { createDispatchRegistry } from "./dispatch.mjs";
import { ALIVE_STATES } from "./runlog.mjs";
import { settleInline } from "./inline-steps.mjs";
import { baseFor, captureBases } from "./run-bases.mjs";
import * as defaultWorktree from "./worktree.mjs";
import { makeDefaultIo } from "./scheduler/run-task.mjs";
import { createRunIdentity } from "./scheduler/run-identity.mjs";
import { createWorktreeGroups } from "./scheduler/worktree-groups.mjs";
import { createLivePaint } from "./scheduler/live-paint.mjs";
import { createHeartbeatTick } from "./scheduler/heartbeat-tick.mjs";
import { createDeterministicSteps } from "./scheduler/deterministic-steps.mjs";
import { createLaunch } from "./scheduler/launch.mjs";
import { priorOk } from "./scheduler/finished-leaf.mjs";
import { releaseEngine } from "./engine-lock.mjs";
import { holdNote } from "./usage.mjs";
import { reclaimRunTrees } from "./reclaim.mjs";

export function launcherSession(env = process.env) {
  return env.CODEX_SESSION_ID || env.CLAUDE_CODE_SESSION_ID || null;
}

export { makeDefaultIo };
export { classifyFailure, pickNewestRunning, runTask, substituteItems, substituteTemplates } from "./scheduler/run-task.mjs";

// Execute the plan's dependency graph under the concurrency cap.
// Returns { summary, summaryPath, digestPath, digestFailed, worktreesKept }.
export async function runPlan(plan, cfg, io = makeDefaultIo(), {
  force = false,
  // Leaf ids to redo cold inside an otherwise resumed run; their dependents follow via the closure.
  redo = new Set(),
  ask = null,
  _writeSummary = writeSummary,
  _reclaim = reclaimRunTrees,
  providerRegistry: suppliedProviderRegistry,
  runnerRegistry,
  providerUsage,
} = {}) {
  const worktree = io.worktree || defaultWorktree;
  const tasks = [...plan.tasks];
  if (plan.digest) tasks.push(buildDigestTask(plan));
  const providerRegistry = suppliedProviderRegistry || defaultProviderRegistry();
  const effectiveRunnerRegistry = runnerRegistry || createDispatchRegistry({ providerRegistry }).runnerRegistry;
  const runtime = { providerRegistry, runnerRegistry: effectiveRunnerRegistry, resultsDir: plan.resultsDir };

  // The one object holding every local the closure groups share. Each group is
  // a createX(ctx) factory in src/scheduler/, created in the order below; a
  // later group reaches an earlier one's function through here.
  const ctx = {
    plan, cfg, io, runtime, worktree, tasks, force, redo, ask,
    // A redo's dependents run cold too: their prior ok results came from the output being redone.
    cold: ((coldIds) => (id) => force || coldIds.has(id))(dependentsClosure(tasks, redo)),
    providerRegistry,
    // normalizeTasks derives worktreeName, but runPlan also accepts hand-built
    // plans — resolveWorktreeName covers both rather than silently skipping isolation.
    nameOf: (t) => resolveWorktreeName(t, providerRegistry),
    children: new Map(),        // id -> live child process, for requestStop to kill
    running: new Map(),         // id -> promise resolving to task id
    state: new Map(tasks.map((t) => [t.id, "pending"])),
    durations: new Map(),
    tokensMap: new Map(),
    costMap: new Map(),         // id -> costUsd, real-key leaves only (feeds the corpus)
    turnsMap: new Map(),        // id -> requests the leaf made: a :cloud leaf's weekly-quota share
    startedAt: new Map(),
    activityMap: new Map(),     // id -> latest tool-call description
    lastEventAt: new Map(),     // id -> ms of last stream event (liveness)
    lastActivityLogAt: new Map(),
    attempts: new Map(),        // id -> retries consumed on the current model
    usedFallback: new Set(),    // ids already switched to their fallbackModel
    worktreesKept: [],
    // Memory survivability (D3/D4): ids parked because free memory is under
    // minFreeMemMb (spawn floor, or a valve kill's landing state); ids the valve
    // has just killed, read once by launch() to classify that settle as a park
    // rather than a failure. memoryParkCount is the closing block's leaf count.
    memoryParked: new Set(),
    memoryStopped: new Set(),
    memoryParkCount: 0,
    // Declared above the try: the closing summary reads them after it.
    truncations: [],
    // Citation refutations that Stage 1 kept — surfaced loud in the closing block,
    // the same register as a truncation: coverage the reader must not mistake for full.
    refutations: [],
    // Coverage shortfalls kept (D9), surfaced in the same loud closing channel.
    coverageGaps: [],
    // Groups of a shared worktree: name -> [task ids, in manifest order].
    groupMembers: new Map(),
    groupFinal: new Map(),
    groupFirst: new Map(),
    wake: () => {},             // resolves the loop's idle wait when a retry re-arms
    stopRequested: false,
    stopReason: null,
    retryWaiting: 0,            // leaves sleeping out a backoff
    retryTimers: new Set(),     // their timer handles; the finally clears any still parked
    // Single-shot projection warn: spend so far vs worst-case remaining leaves.
    completedLeaves: 0,
    spentTokens: 0,
    spentUsd: 0,
    costIsRealComplete: true,   // every completed leaf so far: real-key-billed costUsd
    costWarnFired: false,
    digestPath: null,
    digestFailed: false,
  };

  initResultsDir(plan.resultsDir);
  // Pin the run's base commits BEFORE anything dispatches: every tree is cut from
  // one of these (worktree.mjs), so a leaf that waits on `after` cannot end up
  // standing on commits that landed in the checkout while the run was in flight.
  // A resume reuses the file an earlier engine wrote; --force recaptures.
  ctx.bases = captureBases(tasks, { resultsDir: plan.resultsDir, cwd: plan.cwd }, io, { force });
  ctx.baseFor = (repo) => baseFor(ctx.bases, repo, plan.resultsDir);
  // A prior `swarm stop` leaves its marker and no other engine is live here (cmdRun
  // refuses one): clear it before any await, so a stop landing during startup still counts.
  rmSync(stopPath(plan.resultsDir), { force: true });
  // P1: the run records its own intent — the effective plan persists beside
  // the outcomes it produced, so the corpus can answer "what was asked".
  writeManifestSnapshot(plan.resultsDir, effectivePlanDoc(plan));

  Object.assign(ctx, createRunIdentity(ctx));
  runtime.identity = ctx.durableIdentity;
  Object.assign(ctx, createWorktreeGroups(ctx));
  Object.assign(ctx, createLivePaint(ctx));
  Object.assign(ctx, createDeterministicSteps(ctx));
  Object.assign(ctx, createLaunch(ctx));

  // Health check, once per run, only when any open-model task exists: any
  // response from the provider endpoint counts as up; fail the run fast with
  // a clear message when it is unreachable.
  // Preflights must see composed leaves too — a manifest node's children are
  // known statically even though they splice in at run time.
  const leafView = tasks.flatMap((t) => (t.childPlan ? t.childPlan.tasks.map((c) => ({ ...c, id: childId(t.id, c.id), parentId: t.id })) : [t]));
  // On resume a leaf whose saved result is ok has finished, whether or not it re-runs
  // on a drifted key, so it never drags its provider into a preflight or an
  // exhausted-usage abort. If it does re-run and hits quota, launch keeps its result.
  const resuming = !force && !ask;
  const providerGroups = new Map();
  // Both preflights can throw to abort the run before dispatch — caught here
  // just to remove the signal handlers first; the leaked-listener bug (a later
  // test's process.emit("SIGINT") firing this run's stale handler) is worse
  // than the throw itself, since it corrupts unrelated tests.
  try {
    for (const task of leafView) {
      if (isAgentless(task) || task.model === "manifest") continue;
      if (resuming && !redo.has(task.id) && priorOk(plan.resultsDir, task.id)) continue;
      const identity = providerRegistry.resolve(task, {
        cache: cfg.modelCache || cfg.models || [],
        config: cfg,
      });
      if (!providerGroups.has(identity.provider)) providerGroups.set(identity.provider, []);
      providerGroups.get(identity.provider).push({ ...task, ...identity });
    }

    for (const [providerId, providerTasks] of providerGroups) {
      const adapter = providerRegistry.get(providerId);
      const context = {
        provider: providerId,
        tasks: providerTasks,
        config: cfg,
        io,
        fetch: io.fetch,
        now: io.now,
        env: io.env || process.env,
        ...(io.codexClient && { client: io.codexClient }),
        usageOptIn: providerUsage === true,
      };
      const preflight = providerRegistry.capability(providerId, "preflight");
      if (preflight) {
        const health = await preflight(context);
        if (health === false || health?.ok === false || health?.available === false) {
          const reason = typeof health === "object" && health.error ? ` (${health.error})` : "";
          throw new Error(`provider '${providerId}' preflight failed${reason} — tasks cannot dispatch`);
        }
      }

      if (providerUsage !== false) {
        const readUsage = providerRegistry.capability(providerId, "readUsage");
        if (readUsage) {
          const usage = await readUsage(context);
          if (usage?.exhausted && providerTasks.some((t) => !t.fallbackModel)) {
            const undefended = providerTasks.filter((t) => !t.fallbackModel).map((t) => t.id).join(", ");
            // Stale means the last number anyone saw, not a live verdict. A real
            // exhaustion is still caught at dispatch by the quota path, so this
            // warns and continues rather than grounding the run.
            if (usage.provenance === "stale") {
              const held = holdNote(usage);
              io.stdout(
                `⚠ provider '${providerId}' usage reads exhausted on a stale reading ` +
                `(as of ${usage.asOf}${usage.reason ? `, ${usage.reason}` : ""})${held ? ` · ${held}` : ""} — dispatching anyway`
              );
            } else {
              throw new Error(`provider '${providerId}' usage is exhausted — ${undefended} cannot dispatch`);
            }
          }
        }
      }
    }

  } catch (e) {
    ctx.offSignals();
    releaseEngine(plan.resultsDir, process.pid);
    throw e;
  }

  // The approval-surface estimate (computed by the CLI) echoes at run start so
  // the consent line and the closing actual sit in the same transcript.
  if (plan.estimate !== undefined) io.stdout(formatEstimate(plan.estimate));

  ctx.started = new Date().toISOString();
  // Read before this run's run-start is appended: every session a previous engine
  // saw start, including leaves it died before settling.
  ctx.recordedSessions = force ? new Map() : recordedSessionRecords(plan.resultsDir);
  // run-start line lets `status` derive pending tasks (ids never seen since
  // the latest run-start are pending) and carries models for the roster view.
  // pid: lets a reader tell a killed engine (no summary, pid gone) from a live one.
  // launcher: the dispatching session's id — CODEX_SESSION_ID first, because a Codex
  // started from a Claude session inherits CLAUDE_CODE_SESSION_ID — absent when the
  // engine runs outside a session, so the run belongs to nobody rather than to
  // whoever asks about it next. A resume appends a fresh run-start, re-stamping.
  appendRunLog(plan.resultsDir, {
    ts: ctx.started, event: "run-start", pid: process.pid,
    ...(launcherSession() ? { launcher: launcherSession() } : {}),
    ...(ask && { ask: ask.taskId }),
    tasks: tasks.map((t) => ({ id: t.id, model: t.model, ...ctx.durableIdentity(t) })),
  });
  // The bases event follows run-start, never precedes it: readers key on the FIRST
  // run-start line to derive pending tasks, and its index is part of the contract.
  appendRunLog(plan.resultsDir, {
    ts: ctx.started, event: "bases",
    bases: Object.fromEntries(ctx.bases),
  });
  ctx.runStartMs = io.now();

  // Resume: an existing ok result satisfies the task without re-running it — its
  // recorded duration and tokens still count. Only when the task key recorded
  // with it matches today's task (task-key.mjs): the run dir is named after the
  // manifest FILE, so `prior.ok` alone replayed an edited prompt's old output,
  // and let a verifier keep a verdict about findings that no longer existed.
  // For a dependent the inputs ARE its deps' outputs, so a re-executing upstream
  // invalidates it whatever its own last run looked like — transitively, since
  // in A → B → C a re-running A invalidates C, which never names A.
  let cachedIds = new Set();
  if (ask) {
    // Every task but the one being interrogated is frozen out of scheduling —
    // an ask must reach its target with no dependent or digest re-running, and
    // no re-run of the target itself. Re-recorded as its TRUE prior state (from
    // the finished run's summary.json), not a blanket "skipped": readRunLog
    // rebuilds per-task state from scratch on every run-start line, so replaying
    // anything else here is what `status` would show for these tasks post-ask.
    const priorSummary = readSummary(plan.resultsDir, { normalize: false });
    // Turns are seeded for every row, the asked leaf included: the ask adds to them,
    // and run-start wipes run.log's per-task turns, so an unseeded row would lose them.
    for (const t of tasks) {
      const priorRow = priorSummary?.tasks?.find((r) => r.id === t.id);
      if (priorRow?.numTurns != null) ctx.turnsMap.set(t.id, priorRow.numTurns);
      if (t.id === ask.taskId) continue;
      ctx.record(t, priorRow?.state ?? "skipped", priorRow?.durationMs ?? null, priorRow?.tokens ?? null);
    }
  } else if (!force) {
    // Validation rejects a {{result:}} or forEach.from/when.from reference to a
    // non-dependency, so `after` is the whole graph the closure runs over.
    cachedIds = cachedClosure(tasks, (t) => !redo.has(t.id) && cacheHit(plan.resultsDir, t, readResult(plan.resultsDir, t.id)));
    for (const t of tasks) {
      if (!cachedIds.has(t.id)) continue;
      const prior = readResult(plan.resultsDir, t.id);
      if (prior.numTurns != null) ctx.turnsMap.set(t.id, prior.numTurns);
      ctx.record(t, "skipped", prior.durationMs ?? null, prior.tokens);
      if (t.isDigest) ctx.digestPath = writeDigestMd(plan.resultsDir, prior.output);
    }
  }

  Object.assign(ctx, createHeartbeatTick(ctx));

  // Block anything whose dependency chain is doomed (fail/timeout/rate-limit/
  // blocked). Independent branches keep going. A fixed point, so a grandchild
  // resolves in the same call.
  const sweepBlocked = () => {
    let changed = true;
    while (changed) {
      changed = false;
      for (const t of tasks) {
        if (ctx.state.get(t.id) === "pending" && ctx.depsDoomed(t)) {
          ctx.record(t, "blocked");
          changed = true;
        }
      }
    }
  };

  // The try (not re-indented, to keep the diff readable) closes after the stopped sweep. Its
  // finally owns the heartbeat and the signal handlers on every exit path.
  try {

  for (;;) {
    sweepBlocked();

    let progressed = false;
    let launched = 0;
    if (!ctx.stopRequested) {
      const seats = await settleInline(tasks, {
        pending: (t) => ctx.state.get(t.id) === "pending",
        depsSatisfied: ctx.depsSatisfied, passesWhen: ctx.passesWhen,
        expandForEach: ctx.expandForEach, expandManifest: ctx.expandManifest,
        runAggregate: ctx.runAggregate, runManifestAggregate: ctx.runManifestAggregate,
        runCompute: ctx.runCompute, runIntegrate: ctx.runIntegrate,
      });
      progressed = seats.progressed;
      for (const t of seats.ready) {
        if (ctx.running.size >= plan.concurrency) break;
        // Spawn floor (D3): only once something is already running — the very
        // first leaf of a run must never be gated by the machine's headroom.
        if (ctx.running.size > 0 && ctx.memLow(cfg.minFreeMemMb)) { ctx.parkForMemory(t); continue; }
        ctx.launch(t);
        launched++;
        // An integrate awaits its own add, so a slow one no longer blocks the loop
        // (the turn between seats below is what keeps callbacks armed); a launch's
        // add is async for the same reason.
        await new Promise((resume) => setImmediate(resume));
        // A stop landing in that turn kills only the children that exist, so a seat
        // launched after it would outlive the sweep that ends the run.
        if (ctx.stopRequested) break;
      }
    }
    // Re-scan once a seat has been spent: a launched leaf can settle inside this batch
    // (the setImmediate turn between seats lets its callbacks run), and the dependents it
    // unlocks must be seated, or the idle check below ends the run with them pending.
    if (progressed || launched) continue;

    // Stop wins: whatever is parked or waiting gets swept to failed:stopped below.
    if (ctx.running.size === 0 && (ctx.stopRequested || (ctx.memoryParked.size === 0 && ctx.retryWaiting === 0))) break;
    if (ctx.running.size > 0) {
      await Promise.race(ctx.running.values());
      // running is keyed by id and released on settlement; state is the truth about
      // what is alive. They can only disagree if a slot was stranded — which silently
      // narrows every later pass, so say so rather than degrading quietly.
      const live = [...ctx.running.keys()].filter((id) => ALIVE_STATES.has(ctx.state.get(id)));
      if (live.length !== ctx.running.size) {
        appendRunLog(plan.resultsDir, {
          ts: new Date().toISOString(), event: "slot-leak",
          held: ctx.running.size, live: live.length,
          stranded: [...ctx.running.keys()].filter((id) => !ALIVE_STATES.has(ctx.state.get(id))),
        });
      }
    } else {
      // nothing running, but leaves are sleeping out a backoff — idle until
      // the next retry timer re-arms one as pending
      await new Promise((resolve) => { ctx.wake = resolve; });
      ctx.wake = () => {};
    }
  }
  // Defensive: the loop only exits on a pass that settled and launched nothing, so no
  // new failure should be left unswept; this keeps that true if a later exit path breaks it.
  sweepBlocked();
  // A leaf that never got a slot (still pending) or was mid-backoff never runs
  // classifyFailure's stopped branch — say so here, or a stopped run leaves it
  // reading "pending" forever, indistinguishable from a run that just hasn't
  // started it yet.
  if (ctx.stopRequested) {
    for (const t of tasks) {
      if (ctx.state.get(t.id) === "pending" || ctx.state.get(t.id) === "retrying") ctx.record(t, "failed:stopped", 0);
    }
  }
  } finally {
    clearInterval(ctx.heartbeat); ctx.beat.stop();
    for (const timer of ctx.retryTimers) clearTimeout(timer);
    ctx.offSignals();
    // Every leaf has settled: whatever one left running goes now, before collect and the
    // summary, so the run's worktrees are free to prune.
    try { ctx.reapLeaves(null); } catch (err) {
      // A failed sweep must not skip the engine release or the summary, nor replace the run's outcome.
      try { appendRunLog(plan.resultsDir, { ts: new Date().toISOString(), event: "reap-failed", reason: String(err?.message ?? err), ids: [] }); } catch { /* log unwritable */ }
    }
    // The run is over on every one of those exits, stop included — the claim goes
    // with it. A crash never reaches here; the next engine clears that lock itself.
    releaseEngine(plan.resultsDir, process.pid);
  }

  // Ask mode changes exactly one row of a run the engine already finished: the
  // interrogated leaf gains duration/tokens from the ask on top of its prior
  // totals; every other row, and worktreesKept (nothing here re-collects a
  // tree), is carried over byte-verbatim from that finished run's summary.json.
  let summary;
  if (ask) {
    const priorSummary = readSummary(plan.resultsDir) ?? { started: ctx.started, tasks: [], worktreesKept: [] };
    const priorRow = priorSummary.tasks.find((t) => t.id === ask.taskId);
    const askedTask = tasks.find((t) => t.id === ask.taskId);
    const askedRow = {
      ...(priorRow ?? { id: ask.taskId, model: askedTask?.model, resultPath: resultPath(plan.resultsDir, ask.taskId) }),
      ...(askedTask ? ctx.durableIdentity(askedTask) : {}),
      state: "ok",
      durationMs: (priorRow?.durationMs ?? 0) + (ctx.durations.get(ask.taskId) ?? 0),
      tokens: addTokens(priorRow?.tokens ?? emptyTokens(), ctx.tokensMap.get(ask.taskId) ?? emptyTokens()),
      ...(ctx.turnsMap.has(ask.taskId) && { numTurns: ctx.turnsMap.get(ask.taskId) }), // already prior + ask
    };
    const mergedTasks = priorSummary.tasks.map((t) => (t.id === ask.taskId ? askedRow : t));
    summary = {
      ...priorSummary,
      finished: new Date().toISOString(),
      tasks: mergedTasks,
      worktreesKept: priorSummary.worktreesKept,
      totalTokens: mergedTasks.reduce((acc, t) => addTokens(acc, t.tokens ?? emptyTokens()), emptyTokens()),
    };
  } else {
    summary = {
      started: ctx.started,
      finished: new Date().toISOString(),
      ...(ctx.stopRequested && { stopped: true, stopReason: ctx.stopReason }),
      tasks: tasks.map((t) => ({
        id: t.id,
        // model + costUsd feed the estimate corpus (src/estimate.mjs loadCorpus)
        model: t.model,
        ...ctx.durableIdentity(t),
        state: ctx.state.get(t.id),
        durationMs: ctx.durations.get(t.id) ?? null,
        tokens: ctx.tokensMap.get(t.id) ?? null,
        ...(ctx.costMap.has(t.id) && { costUsd: ctx.costMap.get(t.id) }),
        ...(ctx.turnsMap.has(t.id) && { numTurns: ctx.turnsMap.get(t.id) }),
        resultPath: resultPath(plan.resultsDir, t.id),
      })),
      blocked: tasks.filter((t) => ctx.state.get(t.id) === "blocked").map((t) => t.id),
      worktreesKept: ctx.worktreesKept,
      totalTokens: [...ctx.tokensMap.values()].reduce(addTokens, emptyTokens()),
      ...(ctx.truncations.length && { truncations: ctx.truncations }),
      ...(ctx.refutations.length && { refutations: ctx.refutations }),
      ...(ctx.coverageGaps.length && { coverageGaps: ctx.coverageGaps }),
      ...(plan.estimate !== undefined && { estimate: plan.estimate }),
      ...(ctx.costWarnFired && { costWarnFired: true }),
    };
  }
  const summaryPath = _writeSummary(plan.resultsDir, summary);

  // Report mode: the leaf wrote the body AND its own title; the engine APPENDS a
  // one-line Run footnote (+ loud coverage lines). This is the first point where
  // every leaf's final row and the full truncation list are in hand, and the
  // digest, being the terminal node, has already finished.
  //
  // A report is about its subject — the footnote is the only run-mechanics the
  // reader sees, and it lives at the bottom. Best-effort BY CONTRACT: the agent
  // path (digest.md) is load-bearing, the human path is not; a report that fails
  // to materialise never takes the digest down with it.
  let reportPath = null;
  if (plan.digest?.report) {
    try {
      const p = digestReportPath(plan.resultsDir);
      if (existsSync(p)) {
        const body = readFileSync(p, "utf8").trimEnd();
        const footnote = renderProvenance({
          tasks: summary.tasks.filter((t) => t.id !== DIGEST_ID),
          truncations: ctx.truncations,
        });
        writeFileSync(p, `${body}\n\n---\n\n${footnote}`);
        reportPath = p;
      }
    } catch {
      reportPath = null; // a broken report is a missing report, never a broken run
    }
  }

  // requested-but-absent is a distinct, LOUD state — never silence
  const reportMissing = !!plan.digest?.report && !reportPath;

  // After both footnotes (ask mode re-enters runPlan and appends again) and ungated
  // on ctx.digestPath, so a failed digest leaf's report.md still gets its page.
  // A render failure is reported, never fails the run.
  let pagesError = null;
  try {
    renderRunPages(plan.resultsDir, { runName: basename(plan.resultsDir) });
  } catch (e) { pagesError = e.message; }

  // A run keeps its trees for the work nobody landed, never for their build dirs. This runs
  // last, after the summary and the pages, so no failure here can change the run's outcome;
  // the trees' leaves are already dead (the finally's reapLeaves). `ask` re-enters runPlan
  // on a finished run: it frees nothing new and could delete a dir the operator has since
  // rebuilt, so it never reclaims.
  if (!ask) {
    try {
      for (const tree of _reclaim(plan.resultsDir, cfg)) {
        if (tree.error) {
          appendRunLog(plan.resultsDir, {
            ts: new Date().toISOString(), event: "reclaim-failed",
            name: tree.name, path: tree.path, reason: tree.error,
          });
        } else if (tree.removed.length) {
          appendRunLog(plan.resultsDir, {
            ts: new Date().toISOString(), event: "reclaimed",
            name: tree.name, path: tree.path, bytes: tree.bytes,
            removed: tree.removed.map((entry) => entry.path),
          });
        }
      }
    } catch (err) {
      // A failed reclaim must not skip the return or replace the run's outcome.
      try { appendRunLog(plan.resultsDir, { ts: new Date().toISOString(), event: "reclaim-failed", reason: String(err?.message ?? err) }); } catch { /* log unwritable */ }
    }
  }

  return { summary, summaryPath, digestPath: ctx.digestPath, digestFailed: ctx.digestFailed, reportPath, reportMissing, pagesError, worktreesKept: ctx.worktreesKept, memoryParks: ctx.memoryParkCount };
}
