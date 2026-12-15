// Steps 1, 2, 3, 6 — plan file operations.
// Mirrors merge.py: step_1_identify_plans, step_2_verify_done, step_3_update_status,
// step_6_move_plans, step_6b_archive_orphaned_plans, and shared path helpers.
import { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync, readdirSync, realpathSync } from "node:fs";
import { join, basename, relative, dirname, isAbsolute, sep } from "node:path";
import { runGit, gitAddWithRetry, gitCommitWithRetry } from "./rebase.mjs";
import { rowGet, rowsList, rowUpdate } from "../../../src/db/index.mjs";
import { featureWorktreePath } from "../../../src/worktree-paths.mjs";
import { loadPipelineConfig, PIPELINE_DEFAULTS } from "../../../src/pipeline-config.mjs";

// ── Path helpers ───────────────────────────────────────────────────────────────

// Written to the row's notes by a --keep-open merge. The flag is caller state and
// dies with the invocation; the marker survives so a later, ordinary merge does not
// archive the still-open plan of a row that is legitimately done.
export const KEEP_OPEN_MARKER = "[keep-open]";

// The pipeline creates session branches only under a recognised branch type. A
// branch outside them is an operator branch whose whole name is the feature, not
// a <type>/<feature> pair.
//
// `recognised_branch_types` is the target-branch warning list, so it is not read
// here: a target convention such as release/ must not become a session prefix.
function sessionBranchPrefixes(_config) {
  const cfg = _config ?? loadPipelineConfig();
  const configured = cfg?.session_branch_types;
  const types = (configured && configured.length)
    ? configured
    : PIPELINE_DEFAULTS.recognised_branch_types;
  return types
    .map((type) => String(type).trim().replace(/\/+$/, ""))
    .filter(Boolean)
    .map((type) => `${type}/`);
}

export function sessionBranchFeature(branch, _config) {
  const s = String(branch ?? "");
  for (const prefix of sessionBranchPrefixes(_config)) {
    if (s.startsWith(prefix)) return s.slice(prefix.length);
  }
  return s;
}

export function branchSlug(branch, _config) {
  return sessionBranchFeature(branch, _config);
}

// Worktree the orchestrator created for the autonomous/<slug> branch. Internal
// to the merge layer — public worktree resolution lives in worktree-paths.mjs.
function planWorktree(projectRoot, project, slug) {
  return featureWorktreePath({ project, projectRoot, feature: slug });
}

// Per-row plan path lookup. After queue-plan started storing absolute paths,
// the plan's location lives on the row — no need to reconstruct it from a
// `<claudeBase>/repos/<project>/plans/` convention.
export function lookupPlanFile(db, project, slug) {
  if (!db || !project) return null;
  try {
    const row = rowGet(db, project, slug);
    return row?.plan_file ?? null;
  } catch { return null; }
}

// Sessions always live at <projectRoot>/sessions/ (matches Plan #5).
export function sessionsDir(projectRoot) {
  return join(projectRoot, "sessions");
}

// `file` relative to `root` when it lies inside it, else null. Both go through
// realpathSync.native so the result carries the on-disk case: git on Windows
// stages nothing for a wrong-case path (repos/claude vs tracked repos/CLAUDE).
export function repoRelativePath(root, file) {
  if (!root || !file) return null;
  let rel;
  try { rel = relative(realpathSync.native(root), realpathSync.native(file)); }
  catch { return null; }
  if (!rel || isAbsolute(rel) || rel.split(sep)[0] === "..") return null;
  return rel;
}

// Return the plan file path inside the rebased branch's worktree, or null.
// `plan_file` is the absolute path stored on the row; `slug` is the row key.
export function branchPlanPath(projectRoot, project, slug, planFile) {
  const wt = planWorktree(projectRoot, project, slug);
  if (!existsSync(wt)) return null;
  // A plan inside the repo resolves repo-relative, in true case. A plan outside
  // it keeps the old guess at its location (repo-local plans/).
  const inRepo = repoRelativePath(projectRoot, planFile);
  const rel = inRepo ?? (planFile ? relative(dirname(planFile).split("plans")[0] || "/", planFile) : `plans/${slug}.md`);
  const candidate = join(wt, rel);
  if (existsSync(candidate)) return candidate;
  // Fallback: plans/<slug>.md inside the worktree.
  const fallback = join(wt, "plans", `${slug}.md`);
  return existsSync(fallback) ? fallback : null;
}

// ── Regex helpers ──────────────────────────────────────────────────────────────

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// ── Step 1 — Identify plan files ───────────────────────────────────────────────

// Look each branch's plan_file up from the row. Falls back to scanning the
// directory of the FIRST resolved plan file for unrelated branches that lack
// a registered row (rare — predates pipeline tracking).
export function step1IdentifyPlans(db, project, branches, { plansDir, _config } = {}) {
  const cfg = _config ?? loadPipelineConfig();
  const mapping = {};
  let fallbackDir = plansDir ?? null;
  for (const branch of branches) {
    const slug = branchSlug(branch, cfg);
    const planFile = lookupPlanFile(db, project, slug);
    if (planFile && existsSync(planFile)) {
      mapping[branch] = planFile;
      if (!fallbackDir) fallbackDir = dirname(planFile);
      process.stdout.write(`[1] ${branch} -> ${planFile}\n`);
      continue;
    }
    if (fallbackDir) {
      const exact = join(fallbackDir, `${slug}.md`);
      if (existsSync(exact)) {
        mapping[branch] = exact;
        process.stdout.write(`[1] ${branch} -> ${exact} (sibling-fallback)\n`);
        continue;
      }
      let hits = [];
      try {
        hits = readdirSync(fallbackDir)
          .filter(f => f.startsWith(slug) && f.endsWith(".md"))
          .sort()
          .map(f => join(fallbackDir, f));
      } catch {}
      if (hits.length) {
        mapping[branch] = hits[0];
        process.stdout.write(`[1] ${branch} -> ${basename(hits[0])} (glob match in sibling dir)\n`);
        continue;
      }
    }
    mapping[branch] = null;
    process.stdout.write(`[1] ${branch} -> no plan file found (no row registered; no sibling fallback)\n`);
  }
  return mapping;
}

// ── Step 2 helpers ─────────────────────────────────────────────────────────────

function normalizePlanPath(claimed, project) {
  let p = claimed.replace(/\\/g, "/").trim();
  if (/^[A-Za-z]:\//.test(p)) {
    const parts = p.split("/");
    const idx = parts.indexOf(project);
    if (idx !== -1) p = parts.slice(idx + 1).join("/");
  }
  return p;
}

// Returns true when a plan-claimed path is outside the project tree and can
// never appear in a squash diff. Two cases:
//   1. HOME-relative shorthands (~/, $HOME/, ${HOME}/) — operator-installed
//      hooks and user-global skills live here by design.
//   2. Absolute paths that normalizePlanPath couldn't reduce (project name not
//      in their segments) — they resolve outside the repo root.
export function isExternalPath(rawPath, normalizedPath) {
  const p = rawPath.replace(/\\/g, "/").trim();
  if (p.startsWith("~/") || p.startsWith("$HOME/") || p.startsWith("${HOME}/")) return true;
  const n = (normalizedPath || "").replace(/\\/g, "/");
  return /^[A-Za-z]:\//.test(n) || n.startsWith("/");
}

function extractPlanFiles(planText) {
  const hm = /^#{1,6}\s*Files Changed\s*$/m.exec(planText);
  if (!hm) return [];

  const sectionStart = hm.index + hm[0].length;
  const ah = /^#{1,6}\s+\S/m.exec(planText.slice(sectionStart));
  const sectionEnd = ah ? sectionStart + ah.index : planText.length;
  const section = planText.slice(sectionStart, sectionEnd);

  const bulletRe = /^\s*[-*]\s+`([^`]+)`\s*(?:\*?\(([^)*]+?)\)\*?)?/mg;
  const out = [];
  let bm;
  while ((bm = bulletRe.exec(section)) !== null) {
    const path = bm[1].trim();
    const verbRaw = (bm[2] || "").trim().toLowerCase();
    let verbLead = (verbRaw.split(/\s+/)[0] || "").replace(/[—–\-,;:]+$/, "");
    out.push([path, verbLead]);
  }
  return out;
}

function verifyPlanFilesInDiff(planText, branch, projectRoot, targetBranch, project) {
  const claimed = extractPlanFiles(planText);
  if (!claimed.length) return [];

  const result = runGit(["diff", "--name-only", `${targetBranch}...${branch}`], projectRoot, { check: false });
  if (result.code !== 0) {
    return [`${branch}: content-verification: \`git diff\` failed (${result.stderr.trim() || "unknown error"})`];
  }

  const diffFiles = new Set(result.stdout.split("\n").map(l => l.trim()).filter(Boolean));
  const missing = [];

  for (const [path, verb] of claimed) {
    const norm = normalizePlanPath(path, project);
    if (isExternalPath(path, norm)) {
      process.stdout.write(`[2] WARN: [external-skip] ${path} — not in squash diff (outside project tree)\n`);
      continue;
    }
    if (diffFiles.has(norm)) continue;
    if ([...diffFiles].some(df => df.endsWith("/" + norm) || norm.endsWith("/" + df))) continue;
    missing.push(`  - \`${path}\` (claimed: ${verb || "changed"})`);
  }

  if (missing.length) {
    return [
      `${branch}: plan's \`## Files Changed\` lists files NOT in the squash diff ` +
      `(target=${targetBranch}, branch=${branch}):\n` +
      missing.join("\n") +
      "\n  Fix: implement the missing files on the branch, or remove " +
      "them from the plan's Files Changed list if they were dropped.",
    ];
  }
  return [];
}

// ── Step 2 — Verify definition of done ────────────────────────────────────────

export async function step2VerifyDone(db, planFiles, projectRoot, project, { skipTesting = false, targetBranch = "main", _config } = {}) {
  const cfg = _config ?? loadPipelineConfig();
  const blockers = [];
  const rows = db ? rowsList(db, project) : [];
  const rowMap = Object.fromEntries(rows.map(r => [r.feature, r]));

  for (const [branch, plan] of Object.entries(planFiles)) {
    const slug = branchSlug(branch, cfg);
    const bp = branchPlanPath(projectRoot, project, slug, plan);
    const planToRead = bp || plan;

    if (planToRead && existsSync(planToRead)) {
      const text = readFileSync(planToRead, "utf8");

      const verifyBlockers = verifyPlanFilesInDiff(text, branch, projectRoot, targetBranch, project);
      blockers.push(...verifyBlockers);

      const needsTestingRe = /^\s*[-*]\s+.*\(needs testing\)/gim;
      if (needsTestingRe.test(text)) {
        if (skipTesting) {
          if (!bp && repoRelativePath(projectRoot, plan)) {
            process.stdout.write(`[2] WARN: ${branch}: plan is inside the merged repo but has no branch copy — (needs testing) items left as written; target checkout left clean\n`);
          } else {
            const newText = text.replace(/(\(needs testing\))/gi, "(skipped)");
            writeFileSync(planToRead, newText, "utf8");
            const count = (text.match(/^\s*[-*]\s+.*\(needs testing\)/gim) || []).length;
            if (bp && planToRead === bp) {
              const wt = planWorktree(projectRoot, project, slug);
              await gitAddWithRetry(wt, relative(wt, planToRead));
              await gitCommitWithRetry(wt, "-m", `[merge --skip-testing] mark (needs testing) -> (skipped) in ${slug} plan`);
            }
            process.stdout.write(`[2] WARNING: ${branch}: ${count} (needs testing) item(s) marked (skipped) — operator override\n`);
          }
        } else {
          blockers.push(`${branch}: plan has (needs testing) items — finish or mark with explicit note`);
        }
      }
    }

    const row = rowMap[slug];
    if (!row) {
      process.stdout.write(`[2] ${branch}: no pipeline row (predates tracking)\n`);
      continue;
    }

    const stage = (row.stage || "").trim();
    const qaPass = row.qa_pass;

    if (stage === "manual") {
      rowUpdate(db, project, slug, { stage: "merge", qa_pass: qaPass });
      process.stdout.write(`[2] ${branch}: auto-advanced from manual → merge (manual gate override)\n`);
    } else if (stage !== "merge" && stage !== "done") {
      blockers.push(`${branch}: pipeline stage is '${stage}' (expected 'merge')`);
    }

    // qaPass is INTEGER: 0=false, 1=true, null=no verdict.
    if (qaPass === 0) {
      blockers.push(`${branch}: QA Pass is 'false' — fix and re-test before merging`);
    } else if (qaPass == null) {
      blockers.push(`${branch}: QA Pass is '—' — no passing test session`);
    }
  }

  return blockers;
}

// ── Step 3 — Update plan Current Status ───────────────────────────────────────

function locateCurrentStatusBlock(text) {
  const m = /^(#{1,6})\s*Current Status\s*$/m.exec(text);
  if (!m) return null;

  let start = m.index + m[0].length;
  while (start < text.length && text[start] === "\n") start++;

  let end = start;
  while (end < text.length) {
    const lineEnd = text.indexOf("\n", end);
    if (lineEnd < 0) { end = text.length; break; }
    const line = text.slice(end, lineEnd);
    if (line.trim() === "" || line.trimStart().startsWith("#")) break;
    end = lineEnd + 1;
  }
  return [start, end];
}

export function applyPlanStatusEdit(planPath, newStatusLine, oqRemovals = []) {
  let text = readFileSync(planPath, "utf8");
  const block = locateCurrentStatusBlock(text);

  if (block !== null) {
    const [start, end] = block;
    text = text.slice(0, start) + newStatusLine.trimEnd() + "\n" + text.slice(end);
  } else {
    text = text.trimEnd() + `\n\n## Current Status\n\n${newStatusLine.trimEnd()}\n`;
  }

  for (const bullet of oqRemovals) {
    const snippet = bullet.trim();
    if (!snippet) continue;
    const pattern = new RegExp(`^[ \\t]*[-*]\\s*${escapeRegex(snippet)}[^\\n]*\\n`, "gm");
    text = text.replace(pattern, "");
  }

  writeFileSync(planPath, text, "utf8");
}

export async function step3UpdateStatus(planFiles, projectRoot, project, { testRefs = {}, mergeDate = null, keepOpen = false, _config } = {}) {
  // --keep-open: the plan keeps tracking what remains, so no completion status is written.
  if (keepOpen) {
    process.stdout.write("[3] --keep-open: Current Status left unchanged\n");
    return;
  }
  const cfg = _config ?? loadPipelineConfig();
  const today = mergeDate || new Date().toISOString().slice(0, 10);

  for (const [branch, plan] of Object.entries(planFiles)) {
    if (!plan) continue;
    const slug = branchSlug(branch, cfg);
    const bp = branchPlanPath(projectRoot, project, slug, plan);
    const planToEdit = bp || plan;

    if (!bp && repoRelativePath(projectRoot, plan)) {
      process.stdout.write(`[3] WARN: ${branch}: plan is inside the merged repo but no branch copy was found under ${planWorktree(projectRoot, project, slug)} — status line skipped; target checkout left clean\n`);
      continue;
    }

    process.stdout.write(`[3] Updating Current Status for ${branch}\n`);
    const testRef = testRefs[branch] || "";
    const statusLine = testRef && testRef !== "(no test report)"
      ? `✓ Merged ${today}. Test: ${testRef}.`
      : `✓ Merged ${today}.`;

    applyPlanStatusEdit(planToEdit, statusLine, []);

    if (bp && planToEdit === bp) {
      const wt = planWorktree(projectRoot, project, slug);
      await gitAddWithRetry(wt, relative(wt, planToEdit));
      await gitCommitWithRetry(wt, "-m", `[merge] update ${slug} Current Status post-test`);
    }
  }
}

// ── Step 6 — Move plans to complete/ ──────────────────────────────────────────

export function step6MovePlans(planFiles, { keepOpen = false } = {}) {
  // --keep-open: a branch that only ADVANCES its plan still has to land, so the plan
  // stays in plans/ and no completion status is written.
  if (keepOpen) {
    process.stdout.write("[5] --keep-open: plan(s) left in plans/; no completion status written\n");
    return;
  }
  for (const [_branch, plan] of Object.entries(planFiles)) {
    if (!plan || !existsSync(plan)) continue;
    const completeDir = join(dirname(plan), "complete");
    mkdirSync(completeDir, { recursive: true });
    const dest = join(completeDir, basename(plan));
    renameSync(plan, dest);
    process.stdout.write(`[5] Moved ${basename(plan)} -> complete/\n`);

    const stem = basename(plan, ".md");
    const testPlan = join(dirname(plan), `${stem}-test-plan.md`);
    if (existsSync(testPlan)) {
      renameSync(testPlan, join(completeDir, basename(testPlan)));
      process.stdout.write(`[5] Moved ${basename(testPlan)} -> complete/\n`);
    }
  }
}

// ── Step 6b — Archive orphaned done plans ──────────────────────────────────────

// Enumerate the orphan plan and test-plan moves shared by the pre-check, step 6b, and step 7.
// Exclude the current keep-open branches via excludeSlugs and preserve that exclusion
// on later merges via the row's keep-open marker.
export function orphanArchiveMoves(db, project, { plansDir, excludeSlugs = [] } = {}) {
  if (!db || !project) return [];
  const rows = rowsList(db, project);
  const doneRows = rows.filter(r => r.stage === "done" && r.plan_file);
  if (!doneRows.length) return [];

  const doneSlugs = new Set(doneRows.map(r => r.feature));
  const keptOpen = new Set(
    doneRows.filter(r => (r.notes_extra || "").includes(KEEP_OPEN_MARKER)).map(r => r.feature),
  );
  const excluded = new Set(excludeSlugs);
  const plansDirs = plansDir
    ? new Set([plansDir])
    : new Set(doneRows.map(r => dirname(r.plan_file)).filter(d => basename(d) !== "complete"));

  const moves = [];
  for (const dir of plansDirs) {
    if (!existsSync(dir)) continue;

    let entries;
    try { entries = readdirSync(dir).filter(f => f.endsWith(".md")); }
    catch { continue; }

    let completed;
    try { completed = new Set(readdirSync(join(dir, "complete"))); }
    catch { completed = new Set(); }

    for (const file of entries) {
      if (completed.has(file)) continue;
      const slug = file.slice(0, -3);
      if (!doneSlugs.has(slug) || excluded.has(slug) || keptOpen.has(slug)) continue;

      // Never overwrite an archived plan: an existing complete/ copy is authoritative.
      const dest = join(dir, "complete", file);
      if (existsSync(dest)) continue;
      moves.push({ src: join(dir, file), dest });

      const testPlan = `${slug}-test-plan.md`;
      const testDest = join(dir, "complete", testPlan);
      if (existsSync(join(dir, testPlan)) && !completed.has(testPlan) && !existsSync(testDest)) {
        moves.push({ src: join(dir, testPlan), dest: testDest });
      }
    }
  }
  return moves;
}

// Walk distinct plan dirs from done-rows' plan_files. Within each dir, move
// any .md file matching a done-slug into <dir>/complete/ if not already there.
// Returns the moves it performed so the caller can stage both sides of each.
export function step6bArchiveOrphanedPlans(db, project, { plansDir, excludeSlugs = [] } = {}) {
  const moves = orphanArchiveMoves(db, project, { plansDir, excludeSlugs });
  for (const { src, dest } of moves) {
    mkdirSync(dirname(dest), { recursive: true });
    renameSync(src, dest);
  }

  const archived = moves.filter(m => !basename(m.src).endsWith("-test-plan.md"));
  if (archived.length) {
    const preview = archived.slice(0, 5).map(m => basename(m.src)).join(", ") +
      (archived.length > 5 ? "..." : "");
    process.stdout.write(`[5b] Archived ${archived.length} orphaned done plans: ${preview}\n`);
  }
  return moves;
}
