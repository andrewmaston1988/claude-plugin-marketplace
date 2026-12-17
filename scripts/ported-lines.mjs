#!/usr/bin/env node
// Advisory switch-over report for the Swarm Rust cut-over.
// Counts non-test Rust lines under plugins/swarm/rust/src/**/*.rs and remaining
// JS lines under plugins/swarm/src/**/*.mjs + plugins/swarm/hooks/*.mjs,
// reporting both against the Stage 0 baseline (commit 6f1a47cc).

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const STAGE0_BASELINE = Object.freeze({
  commit: "6f1a47cc",
  jsSrcLines: 33105,
  jsHooksLines: 1783,
  jsTotalLines: 34888,
});

function walkFiles(dir, ext, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, ext, out);
    else if (entry.isFile() && entry.name.endsWith(ext)) out.push(full);
  }
  return out;
}

/** Count lines in a Rust source file, excluding `#[cfg(test)]` blocks. */
export function countRustProdLines(content) {
  if (!content) return 0;
  const lines = content.split(/\r?\n/);
  let count = 0;
  let pendingCfgTest = false;
  let skipping = false;
  let braceDepth = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!skipping) {
      if (trimmed.startsWith("#[cfg(test)]")) {
        pendingCfgTest = true;
        continue;
      }
      if (pendingCfgTest) {
        const opens = (line.match(/\{/g) || []).length;
        const closes = (line.match(/\}/g) || []).length;
        if (opens > 0) {
          braceDepth = opens - closes;
          skipping = braceDepth > 0;
          pendingCfgTest = false;
          continue;
        }
        if (trimmed.endsWith(";")) {
          pendingCfgTest = false;
          continue;
        }
        // Still on an attribute or signature line before the opening brace.
        continue;
      }
      count++;
    } else {
      const opens = (line.match(/\{/g) || []).length;
      const closes = (line.match(/\}/g) || []).length;
      braceDepth += opens - closes;
      if (braceDepth <= 0) {
        skipping = false;
        braceDepth = 0;
      }
    }
  }
  return count;
}

function countAllLines(content) {
  return content ? content.split(/\r?\n/).length : 0;
}

export function measureRepo(rootDir = REPO_ROOT, baseline = STAGE0_BASELINE) {
  const swarmRoot = join(rootDir, "plugins", "swarm");
  const rustSrcDir = join(swarmRoot, "rust", "src");
  const jsSrcDir = join(swarmRoot, "src");
  const jsHooksDir = join(swarmRoot, "hooks");

  const rustFiles = walkFiles(rustSrcDir, ".rs");
  const jsSrcFiles = walkFiles(jsSrcDir, ".mjs");
  const jsHookFiles = walkFiles(jsHooksDir, ".mjs");

  const rustProdLines = rustFiles.reduce(
    (sum, f) => sum + countRustProdLines(readFileSync(f, "utf8")),
    0,
  );
  const jsSrcLines = jsSrcFiles.reduce(
    (sum, f) => sum + countAllLines(readFileSync(f, "utf8")),
    0,
  );
  const jsHooksLines = jsHookFiles.reduce(
    (sum, f) => sum + countAllLines(readFileSync(f, "utf8")),
    0,
  );
  const jsRemainingLines = jsSrcLines + jsHooksLines;
  const jsRetiredLines = baseline.jsTotalLines - jsRemainingLines;
  const rustToBaselinePct = baseline.jsTotalLines > 0
    ? Number(((rustProdLines / baseline.jsTotalLines) * 100).toFixed(1))
    : 0;
  const retiredPct = baseline.jsTotalLines > 0
    ? Number(((jsRetiredLines / baseline.jsTotalLines) * 100).toFixed(1))
    : 0;

  return {
    baseline,
    rustFiles: rustFiles.length,
    rustProdLines,
    jsSrcFiles: jsSrcFiles.length,
    jsSrcLines,
    jsHookFiles: jsHookFiles.length,
    jsHooksLines,
    jsRemainingLines,
    jsRetiredLines,
    rustToBaselinePct,
    retiredPct,
  };
}

export function formatReport(m) {
  return [
    `Swarm Rust cut-over line report (advisory, Stage 0 baseline ${m.baseline.commit}: ${m.baseline.jsTotalLines} JS lines):`,
    `  Rust prod (rust/src/**/*.rs, excl. #[cfg(test)]): ${m.rustProdLines} lines (${m.rustFiles} files, ${m.rustToBaselinePct}% of baseline)`,
    `  JS remaining (src/ + hooks/): ${m.jsRemainingLines} lines (${m.jsSrcLines} src in ${m.jsSrcFiles} files, ${m.jsHooksLines} hooks in ${m.jsHookFiles} files)`,
    `  JS net delta vs baseline: ${m.jsRetiredLines >= 0 ? `-${m.jsRetiredLines}` : `+${Math.abs(m.jsRetiredLines)}`} lines (${m.retiredPct}%)`,
  ].join("\n");
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  process.stdout.write(`${formatReport(measureRepo())}\n`);
}
