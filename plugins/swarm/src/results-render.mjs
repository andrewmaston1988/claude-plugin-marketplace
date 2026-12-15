// Everything the run paints to stdout: the live roster, the one-shot status
// view, the report footnote and the closing block. Storage lives in results.mjs.
import { join, resolve } from "node:path";
import { bold, dim, green, red, cyan, magenta, yellow, paint } from "./ui.mjs";
import { workTokens } from "./stream.mjs";
import { readRun } from "./runlog.mjs";
import { readEngineLock, engineClaimStale } from "./engine-lock.mjs";
import { readMirrorMark } from "./wsl/mirror-mark.mjs";

// ── stdout contract ───────────────────────────────────────────────────────────
// The run repaints a full roster snapshot (header, one row per task, counts
// footer) on every state change and on a heartbeat, then a closing block:
// digest path, summary path, total tokens, kept worktrees. NEVER raw output.

const GLYPHS = {
  ok: "✓",
  failed: "✗",
  "failed:timeout": "✗",
  "failed:stopped": "✗",
  interrupted: "✗",
  "rate-limited": "⧖",
  quota: "⏳",
  retrying: "↻",
  blocked: "⊘",
  skipped: "↷",
  running: "◐",
  pending: "·",
};

// States whose rows carry an explicit [state] tag; ok/running/pending read
// from the glyph alone.
const TAGGED = new Set(["failed", "failed:timeout", "failed:stopped", "interrupted", "rate-limited", "quota", "blocked", "skipped"]);

const FOOTER_ORDER = ["ok", "failed", "interrupted", "rate-limited", "quota", "blocked", "skipped", "running", "retrying", "pending"];

export function formatTokens(n) {
  if (!n) return "—";
  if (n < 1000) return String(n);
  const trim = (s) => s.replace(/\.0+$/, "");
  if (n < 1e6) return trim((n / 1000).toFixed(1)) + "k";
  return trim((n / 1e6).toFixed(2)) + "M";
}

const fmtSecs = (ms) => `${Math.max(0, Math.round(ms / 1000))}s`;

function fmtElapsed(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
}

// Which leaves earn a row when the roster cannot show them all: the ones being
// watched, then the ones that went wrong, and only then the settled majority.
const ROW_PRIORITY = [
  "running", "retrying", "rate-limited", "quota",
  "failed", "failed:timeout", "failed:stopped", "interrupted", "blocked",
  "ok", "skipped", "pending",
];
const rank = (state) => {
  const i = ROW_PRIORITY.indexOf(state);
  return i === -1 ? ROW_PRIORITY.length : i;
};

// A leaf that finished cleanly is news for a moment and clutter thereafter, so
// clean finishers age out: each new one displaces the stalest. Without this the
// first leaf to complete holds a row for the entire run.
const AGES_OUT = new Set(["ok", "skipped"]);
const finishedMs = (t) =>
  t.startedMs != null && t.durationMs != null ? t.startedMs + t.durationMs : -Infinity;

// Provider is part of the durable identity, but repeating it on every unique
// row makes the compact roster harder to scan. Qualify only the model ids that
// would otherwise be ambiguous in this view.
export function displayIdentity(value, roster = []) {
  const model = String(value?.model || "?");
  const providers = new Set(roster.filter((row) => row?.model === model && row?.provider).map((row) => row.provider));
  return providers.size > 1 && value?.provider ? `${value.provider}/${model}` : model;
}

// Full-run snapshot. tasks: [{ id, model, state, durationMs?, startedMs?, tokens?,
// activity?, lastEventMs? }] in the src/stream.mjs shape. maxLines caps the rendered
// height — the harness renders through a fixed-height window, so a taller roster loses
// its header and top rows. Past the budget the rest collapse into one count line; header
// and footer are never dropped, and the footer counts EVERY leaf, shown or not.
// `costOf(tasks)` is the text priced beside the work tokens, handed in rather than imported:
// run-cost.mjs reaches this file through cost.mjs -> results.mjs, so importing it back would cycle.
export function renderRoster({ title, tasks, now, startedMs, quietWarnMs, maxLines, costOf }) {
  const all = tasks.map((t) => ({ ...t, model: displayIdentity(t, tasks) }));
  // Under a budget the blank spacers always go: the windowed view renders them
  // inconsistently, so keeping them makes the rendered height unpredictable for
  // the very budget we are rendering to. Layout is then exactly
  // header + rows + [overflow] + footer. Leaves collapse only past that.
  const compact = maxLines != null;
  const overflows = maxLines != null && all.length + 2 > maxLines;
  let hidden = [];
  let norm = all;
  if (overflows) {
    // header + footer + the overflow line leave this many rows for leaves
    const budget = Math.max(1, maxLines - 3);
    const order = new Map(all.map((t, i) => [t, i]));
    const ranked = [...all].sort((a, b) =>
      rank(a.state) - rank(b.state) ||
      (AGES_OUT.has(a.state) ? finishedMs(b) - finishedMs(a) : 0));
    norm = ranked.slice(0, budget).sort((a, b) => order.get(a) - order.get(b));
    hidden = ranked.slice(budget);
  }
  const activityCell = (t) => {
    if (t.state === "retrying") return t.activity || ""; // the retry/fallback note
    if (t.state !== "running") return "";
    if (t.lastEventMs != null && quietWarnMs != null && now - t.lastEventMs > quietWarnMs) {
      return `⚠ quiet ${fmtSecs(now - t.lastEventMs)}`;
    }
    return t.activity || "";
  };
  const cells = norm.map((t) => ({
    glyph: GLYPHS[t.state] || "?",
    dur: t.state === "running" && t.startedMs != null ? fmtSecs(now - t.startedMs)
      : t.durationMs != null ? fmtSecs(t.durationMs) : "—",
    tok: formatTokens(workTokens(t.tokens)), // the leaf's work, same figure as the footer
    tag: TAGGED.has(t.state) ? ` [${t.state}]` : "",
    act: activityCell(t),
  }));
  const width = (get, min) => Math.max(min, ...norm.map((t, i) => get(t, cells[i]).length));
  const idW = width((t) => t.id, 2);
  const modelW = width((t) => t.model, 2);
  const durW = width((_, c) => c.dur, 1);
  const tokW = width((_, c) => c.tok, 1);

  const spacer = compact ? [] : [""];
  const lines = [`swarm · ${title} · ${all.length} tasks · ${fmtElapsed(now - startedMs)}`, ...spacer];
  norm.forEach((t, i) => {
    const c = cells[i];
    const act = c.act ? `  ${(c.act.startsWith("⚠") ? yellow : dim)(c.act)}` : "";
    lines.push(
      `  ${paint(t.state, c.glyph)}  ${bold(t.id.padEnd(idW))}  ${t.model.padEnd(modelW)}  ` +
      `${dim(c.dur.padStart(durW))}  ${c.tok.padStart(tokW)}${paint(t.state, c.tag)}${act}`
    );
  });

  const tally = (rows) => {
    const c = {};
    for (const t of rows) {
      const key = (t.state === "failed:timeout" || t.state === "failed:stopped") ? "failed" : t.state;
      c[key] = (c[key] || 0) + 1;
    }
    return c;
  };

  if (hidden.length) {
    const h = tally(hidden);
    const more = FOOTER_ORDER.filter((k) => h[k]).map((k) => `+${h[k]} ${k}`).join(" · ");
    lines.push(dim(`  … ${more}`));
  }

  // counts and total span EVERY leaf — a collapsed row must not vanish from the tally
  const counts = tally(all);
  const segments = FOOTER_ORDER.filter((k) => counts[k]).map((k) => paint(k, `${counts[k]} ${k}`));
  const total = all.reduce((n, t) => n + workTokens(t.tokens), 0);
  if (total > 0) segments.push(bold(`${formatTokens(total)} tokens`));
  const cost = costOf?.(all);
  if (cost) segments.push(dim(cost));
  lines.push(...spacer, `  ${segments.join(dim(" · "))}`);
  return lines.join("\n");
}

// One-shot progress view for `swarm.mjs status <resultsDir>` — read-only,
// rebuilt from run.log so it matches the live snapshot exactly. heartbeatMs is the
// engine's own tick bound, threaded from config, so the claim below is judged the
// way a takeover would judge it.
export function renderStatus(dir, now = Date.now(), quietWarnMs = 60000, costOf, heartbeatMs = 15_000) {
  // Absolutise first: a relative resultsDir silently resolves against the
  // *viewer's* cwd (watch terminal), not the run's — the classic mismatch.
  dir = resolve(dir);
  const run = readRun(dir, { now, quietWarnMs });
  // A WSL run's dir is a mirror the service fills. The service records the run (wsl.json) when its
  // engine prints resultsDir:, before that engine writes run.log, so the mark can be there alone.
  if (!run && readMirrorMark(dir)) {
    return `starting — ${dir} mirrors a WSL run whose engine has not written run.log yet; check again in a few seconds.`;
  }
  if (!run) {
    // The engine claims the dir before its estimate walk and writes run.log only after, so a
    // status taken in that window finds a lock and no log: a starting run, not a wrong path.
    // An engine gone under the engine's own liveness and heartbeat checks is a crash in that
    // window, not a run to wait on — the retry wording is only for a claim that looks held.
    const lock = readEngineLock(dir);
    if (lock) {
      if (engineClaimStale(dir, lock, { heartbeatMs })) {
        return `the engine that claimed ${dir}${lock.iso ? ` at ${lock.iso}` : ""}${lock.pid ? ` (pid ${lock.pid})` : ""} is gone without writing ${join(dir, "run.log")} (absolute) — its claim is stale; re-running the manifest takes it over.`;
      }
      return `starting — an engine claimed ${dir}${lock.iso ? ` at ${lock.iso}` : ""} and has not written run.log yet; check again in a few seconds.`;
    }
    return `no run.log at ${join(dir, "run.log")} (absolute) — either the run has not started or this is not the run's resultsDir; pass the absolute path printed at dispatch.`;
  }
  return renderRun(run, { now, quietWarnMs, costOf });
}

// The roster view of an already-read run (see src/runlog.mjs readRun). Rows the
// log never mentioned are graph-only (agentless nodes) and stay off the roster,
// which counts leaves the engine dispatched.
export function renderRun(run, { now = Date.now(), quietWarnMs = 60000, costOf } = {}) {
  const { dir } = run;
  // A dead engine settles nothing: run.log's last word for its live leaves stays
  // "running" forever, so the heartbeat (via readRun's abortedMs) overrides it.
  const dead = run.abortedMs != null;
  const tasks = run.tasks
    .filter((t) => t.kind !== "agentless" || t.lastEventMs != null)
    .map((t) => (dead && (t.state === "running" || t.state === "retrying") ? { ...t, state: "interrupted" } : t));
  const lines = [
    `${bold("run:")} ${cyan(dir)}`,
    ...(dead ? [yellow(`⚠ engine dead — no heartbeat since ${new Date(run.abortedMs).toISOString()}. Re-run the manifest: interrupted leaves resume their own sessions.`)] : []),
    "",
    renderRoster({ title: run.name, tasks, now, startedMs: run.startedMs ?? now, quietWarnMs, costOf }),
    "",
    `${bold("results:")} ${join(dir, "results")}`,
  ];
  if (run.digestPath) lines.push(`${bold("digest:")} ${green(run.digestPath)}`);
  if (run.reportPath) lines.push(`${bold("report:")} ${green(run.reportPath)}`);
  if (run.summaryPath) lines.push(`${bold("summary:")} ${run.summaryPath}`);
  return lines.join("\n");
}

// ── report provenance — a one-line footnote, APPENDED ───────────────────────────
// A report is about its SUBJECT, so provenance is a single italic Run line at the
// bottom — no goal heading, table, or token/cost column (that is MODEL-facing).
// The ONE exception: a coverage failure stays LOUD, reusing the exact
// truncationLines wording. The model may not know to say it; the engine does.

// Both truncation kinds, worded exactly as the closing block words them — a cut
// only the engine knows about is how an unverified finding reads as verified.
// List items, not bare lines: consecutive markdown lines collapse into one
// run-on paragraph, which is how two separate coverage gaps read as one.
export function truncationLines(truncations) {
  return truncations.map((tr) => tr.kind === "prompt"
    ? `- ⚠ **${tr.id}**: \`{{result:${tr.depId}}}\` inlined ${tr.kept} of ${tr.total} chars — the rest was NOT seen by this leaf.`
    : `- ⚠ **${tr.id}**: forEach ran the first ${tr.kept} of ${tr.total} items (maxItems cap) — the remainder was NOT covered.`);
}

export function renderProvenance({ tasks = [], truncations = [] }) {
  const lines = [];

  // coverage failures FIRST and loud — they change what the reader believes
  const warn = truncationLines(truncations);
  if (warn.length) lines.push(...warn, "");

  // the one-line run footnote: id · model · duration, nothing else. Human-scaled
  // duration — "45s", "12m", "1h40m" — never "6000s".
  const compactDur = (ms) => {
    if (ms < 90000) return `${Math.round(ms / 1000)}s`;
    const m = Math.round(ms / 60000);
    return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h${m % 60}m`;
  };
  const bits = tasks.map((t) => {
    const dur = t.durationMs != null ? ` (${compactDur(t.durationMs)})` : "";
    return `${t.id} ${displayIdentity(t, tasks)}${dur}`;
  });
  lines.push(`*Run: ${bits.join(" · ")}*`);
  return lines.join("\n") + "\n";
}

// Shared by formatClosing (a finished run) and recordDeadEngineStop's own stop
// summary (scripts/swarm.mjs) — both name the worktrees a run left behind and,
// when they know where to point, the exact prune command to reclaim them.
// Only when the caller knows both resultsDir and engine: a bare discovery with
// neither would print "node undefined prune undefined", worse than no line.
export function formatKeptWorktrees(worktreesKept, { resultsDir, engine } = {}) {
  const lines = [bold("worktrees kept:")];
  for (const wt of worktreesKept) {
    // A shared chain's branch carries several leaves' commits — name them, so
    // the session merging it knows whose work is on there.
    const chain = wt.taskIds?.length > 1 ? ` ${dim(`(${wt.taskIds.join(" → ")})`)}` : "";
    lines.push(`  ${bold(wt.name)}: ${magenta(wt.branch)} at ${wt.path}${wt.host ? ` on ${wt.host}` : ""}${chain}`);
    // A writer's tree with edits outside git history: loud, with the counts a merge needs.
    const u = wt.uncommitted;
    if (u?.files === null || u?.files > 0) {
      const left = u.files === null ? "tree could not be measured" : `${u.files} uncommitted file${u.files === 1 ? "" : "s"}`;
      lines.push(`    ${red("✗")} ${left}, ${u.commitsAhead} commit${u.commitsAhead === 1 ? "" : "s"} ahead — a merge takes the commits only`);
    }
  }
  if (resultsDir && engine) {
    lines.push(dim(`prune when done: node ${engine} prune ${resultsDir}`));
  }
  return lines.join("\n");
}

// One source for the grading nudge that appears in both the engine closing block
// and the digest.md footer. `gradeable` is produced only when grading.enabled is
// true, so callers do not need a separate gate.
export function gradeFooter({ count, resultsDir, cli }) {
  if (!count || count <= 0) return "";
  return [
    bold(`<IMPORTANT>${count} result${count === 1 ? "" : "s"} ${count === 1 ? "is" : "are"} awaiting grading — you MUST always complete this step.</IMPORTANT>`),
    `  node ${cli} grade --init ${resultsDir}`,
    dim("  Fill in every relevant capability and all universal aspects, then grade --file."),
    dim("  This is the only record of how these models performed; skipping it loses the"),
    dim("  run's evidence."),
  ].join("\n");
}

export function formatClosing({ digestPath, reportPath, reportMissing, pagesError, digestFailed, summaryPath, totalTokens, worktreesKept = [], truncations = [], refutations = [], coverageGaps = [], estimate, gradeable, resultsDir, engine, memoryParks = 0, costText }) {
  const lines = [];
  // loud by contract: neither cap may read as full coverage. A capped forEach ran
  // fewer ITEMS; a capped {{result:}} fed a leaf fewer CHARS of its dependency —
  // the latter is how a verifier silently checks a prefix of its finder's findings.
  for (const tr of truncations) {
    if (tr.kind === "prompt") {
      lines.push(`${yellow("⚠")} ${bold(tr.id)}: {{result:${tr.depId}}} inlined ${tr.kept} of ${tr.total} chars — the rest was NOT seen by this leaf; use {{resultPath:${tr.depId}}} to pass the whole result`);
    } else {
      lines.push(`${yellow("⚠")} ${bold(tr.id)}: forEach ran the first ${tr.kept} of ${tr.total} items (maxItems cap) — raise maxItems and re-run to cover the rest`);
    }
  }
  // Same register: a refuted citation is coverage the checker could not confirm.
  // The finding is KEPT and annotated — the verifier wave, not this gate, rules on it.
  for (const rf of refutations) {
    lines.push(`${yellow("⚠")} ${bold(rf.id)}: ${rf.refuted} of ${rf.total} citations could not be verified against the source — the findings are KEPT and annotated; the verifier wave rules on them, not this gate`);
  }
  // Same register again: a read-coverage shortfall the leaf did not close. The
  // output is KEPT (D9) — this line only tells the reader how much it read and
  // what it missed (first 3, then a count).
  for (const cg of coverageGaps) {
    const missed = cg.missed || [];
    const shown = missed.slice(0, 3).join(", ");
    const more = missed.length > 3 ? `, +${missed.length - 3} more` : "";
    const tail = missed.length ? `; missed: ${shown}${more}` : "";
    if (cg.coverageFailed) {
      lines.push(`${red("✗")} ${bold(cg.id)}: engaged with none of its ${cg.required} required inputs — coverage failed`);
    } else if (cg.status === "unparseable") {
      // The engine could not read the leaf's transcript — say that, never "read 0
      // of N", which reads as the leaf having ignored its inputs.
      lines.push(`${yellow("⚠")} ${bold(cg.id)}: transcript could not be parsed — coverage of its ${cg.required} required inputs is unverified, not unmet`);
    } else {
      const missedItems = cg.missedItems ?? missed.length;
      const uncoverableCount = Array.isArray(cg.uncoverable) ? cg.uncoverable.length : (cg.uncoverable || 0);
      const uncoverable = uncoverableCount ? `, uncoverable ${uncoverableCount}` : "";
      lines.push(`${yellow("⚠")} ${bold(cg.id)}: read ${cg.read} of ${cg.required} required — ${missedItems} missed (${missed.length} ranges)${uncoverable}${tail}`);
    }
  }
  if (digestPath) lines.push(`${bold("digest:")} ${green(digestPath)}`);
  else if (digestFailed) lines.push(`${bold("digest:")} ${red("FAILED")} — read summary + per-task results instead`);
  else lines.push(dim("digest: none (no digest block in manifest)"));
  if (reportPath) lines.push(`${bold("report:")} ${green(reportPath)}`);
  // A requested report that never materialised must SAY so. Printing nothing is
  // how you ask for a report and are left wondering where it went.
  else if (reportMissing) lines.push(`${bold("report:")} ${red("NOT WRITTEN")} — report was requested but the digest leaf produced no report.md`);
  if (pagesError) lines.push(`${bold("pages:")} ${red("NOT RENDERED")} — ${pagesError}`);
  lines.push(`${bold("summary:")} ${summaryPath}`);
  if (totalTokens && workTokens(totalTokens) > 0) {
    const input = formatTokens(totalTokens.input + totalTokens.cacheCreation);
    let line = `${bold("tokens:")} ${formatTokens(workTokens(totalTokens))} (input ${input} · output ${formatTokens(totalTokens.output)}${totalTokens.cacheRead ? ` · cache read ${formatTokens(totalTokens.cacheRead)}` : ""})`;
    if (costText) line += ` · ${costText}`;
    // actual-vs-estimate closes the consent loop and audits the corpus
    if (estimate?.tokens) {
      const actual = workTokens(totalTokens);
      const pct = Math.round((actual / estimate.tokens - 1) * 100);
      const verdict = pct === 0 ? "on target" : pct > 0 ? `${pct}% over` : `${-pct}% under`;
      line += dim(` · estimate was ~${formatTokens(estimate.tokens)} (${verdict})`);
    }
    lines.push(line);
  }
  if (worktreesKept.length) {
    lines.push(formatKeptWorktrees(worktreesKept, { resultsDir, engine }));
  }
  // A memory park is normal operation, not a failure — the engine handled the
  // machine running low, and every parked leaf resumed. Say so once, with a count.
  if (memoryParks > 0) {
    lines.push(dim(`${memoryParks} leaf park${memoryParks === 1 ? "" : "s"} for low memory; nothing to do.`));
  }
  // LAST, and printed by the engine — not left to the session's memory. Which
  // model to use for what is otherwise decided by remembered incidents, and the
  // store only fills if something asks. A skill instruction is trust; this is
  // mechanical, and it fires whether or not the skill was ever read.
  if (gradeable?.count > 0) {
    lines.push(gradeFooter(gradeable));
  }
  return lines.join("\n");
}
