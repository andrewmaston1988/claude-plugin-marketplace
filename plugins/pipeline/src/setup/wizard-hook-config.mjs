import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// on_merge_ready hook — fires when a row reaches stage=merge (all projects, regardless of autoMerge).
export async function configureOnMergeReady({ config, nonInteractive, opts, ask, say }) {
  const defMergeHook = config.hooks?.on_merge_ready ?? null;
  const existingMergeReadyFile = join(homedir(), ".pipeline", "hooks", "on-merge-ready.mjs");
  let mergeHook;
  if (nonInteractive) {
    mergeHook = opts.mergeHook !== undefined ? (opts.mergeHook || null) : defMergeHook;
  } else if (!defMergeHook && existsSync(existingMergeReadyFile)) {
    say(`\n  Found existing hook at ${existingMergeReadyFile}`);
    const wire = await ask("  Wire this into config? [Y/n]: ");
    mergeHook = wire.trim().toLowerCase() === "n" ? null : existingMergeReadyFile;
    if (!mergeHook) {
      say("\n  on_merge_ready hook (optional — fires when a row reaches stage=merge).");
      say("  Provide an absolute path to a script/executable, or blank to skip.");
      const raw = await ask(`  on_merge_ready [${defMergeHook ?? "(none)"}]: `);
      mergeHook = raw.trim() || null;
    }
  } else {
    say("\n  on_merge_ready hook (optional — fires when a row reaches stage=merge).");
    say("  Provide an absolute path to a script/executable, or blank to skip.");
    const raw = await ask(`  on_merge_ready [${defMergeHook ?? "(none)"}]: `);
    mergeHook = raw.trim() || defMergeHook || null;
  }
  if (!config.hooks) config.hooks = {};
  if (mergeHook) {
    config.hooks.on_merge_ready = mergeHook;
    say(`  ✓ on_merge_ready: ${mergeHook}`);
  } else if (config.hooks.on_merge_ready) {
    say(`  ✓ on_merge_ready kept: ${config.hooks.on_merge_ready}`);
  } else {
    say("  on_merge_ready not configured — skipped.");
  }
}

// on_merge hook — replaces the local squash merge when set; hook owns the git operation.
export async function configureOnMerge({ config, nonInteractive, opts, ask, say }) {
  const defOnMerge = config.hooks?.on_merge ?? null;
  const existingMergeFile = join(homedir(), ".pipeline", "hooks", "on-merge.mjs");
  let onMerge;
  if (nonInteractive) {
    onMerge = opts.onMerge !== undefined ? (opts.onMerge || null) : defOnMerge;
  } else if (!defOnMerge && existsSync(existingMergeFile)) {
    say(`\n  Found existing hook at ${existingMergeFile}`);
    const wire = await ask("  Wire this into config? [Y/n]: ");
    onMerge = wire.trim().toLowerCase() === "n" ? null : existingMergeFile;
    if (!onMerge) {
      say("\n  on_merge hook (optional — replaces the local squash merge when set).");
      say("  Provide an absolute path to a script/executable, or blank to keep local squash.");
      const raw = await ask(`  on_merge [${defOnMerge ?? "(none — local squash)"}]: `);
      onMerge = raw.trim() || null;
    }
  } else {
    say("\n  on_merge hook (optional — replaces the local squash merge when set).");
    say("  Provide an absolute path to a script/executable, or blank to keep local squash.");
    const raw = await ask(`  on_merge [${defOnMerge ?? "(none — local squash)"}]: `);
    onMerge = raw.trim() || defOnMerge || null;
  }
  if (!config.hooks) config.hooks = {};
  if (onMerge) {
    config.hooks.on_merge = onMerge;
    say(`  ✓ on_merge: ${onMerge}`);
  } else if (config.hooks.on_merge) {
    say(`  ✓ on_merge kept: ${config.hooks.on_merge}`);
  } else {
    say("  on_merge not configured — local squash merge used.");
  }
}

// merge_check hook — detects PRs merged in the platform UI (outside /merge)
// and advances their rows to done. The sole UI-merge detection mechanism.
export async function configureMergeCheck({ config, nonInteractive, opts, ask, say }) {
  const defMergeCheck = config.hooks?.merge_check ?? null;
  const existingMergeCheckFile = join(homedir(), ".pipeline", "hooks", "merge-check.mjs");
  let mergeCheck;
  if (nonInteractive) {
    mergeCheck = opts.mergeCheck !== undefined ? (opts.mergeCheck || null) : defMergeCheck;
  } else if (!defMergeCheck && existsSync(existingMergeCheckFile)) {
    say(`\n  Found existing hook at ${existingMergeCheckFile}`);
    const wire = await ask("  Wire this into config? [Y/n]: ");
    mergeCheck = wire.trim().toLowerCase() === "n" ? null : existingMergeCheckFile;
    if (!mergeCheck) {
      say("\n  merge_check hook (optional — detects PRs merged in the platform UI).");
      say("  Exit 0 = merged -> row advances to done. Without it, UI-merged rows stay at stage=merge.");
      const raw = await ask(`  merge_check [${defMergeCheck ?? "(none)"}]: `);
      mergeCheck = raw.trim() || null;
    }
  } else {
    say("\n  merge_check hook (optional — detects PRs merged in the platform UI).");
    say("  Exit 0 = merged -> row advances to done. Without it, UI-merged rows stay at stage=merge.");
    const raw = await ask(`  merge_check [${defMergeCheck ?? "(none)"}]: `);
    mergeCheck = raw.trim() || defMergeCheck || null;
  }
  if (!config.hooks) config.hooks = {};
  if (mergeCheck) {
    config.hooks.merge_check = mergeCheck;
    say(`  ✓ merge_check: ${mergeCheck}`);
  } else if (config.hooks.merge_check) {
    say(`  ✓ merge_check kept: ${config.hooks.merge_check}`);
  } else {
    say("  merge_check not configured — UI-merged PRs won't auto-advance rows to done.");
  }
}
