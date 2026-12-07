// Proof from a leaf's own transcript that it Read what `mustRead` declared.
// Four runners are understood — claude, codex, cursor, and antigravity; any other runner
// fails closed (null → total miss).

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { isAbsoluteish } from "./roots.mjs";
import { winToWsl } from "./wsl/paths.mjs";
import { countLines, parseCursorReadCalls } from "./coverage-cursor.mjs";
import { CODEX_MODEL_OUTPUT_BYTES, codexCoverable, codexRangeLines, parseCodexReadCalls } from "./coverage-codex.mjs";
import { parseAntigravityReadCalls, antigravityRangeLines } from "./coverage-antigravity.mjs";

export { codexCoverable, codexReadPlan, splitReadPlan, codexWindowedRead } from "./coverage-codex.mjs";

export const READ_DEFAULT_LINES = 2000;
export const TRANSCRIPT_RUNNERS = new Set(["claude", "codex", "cursor", "antigravity"]);
const MAX_ERROR_LINES = 10;

const win32 = () => process.platform === "win32";
export const samePath = (a, b) => {
  const ra = resolve(a), rb = resolve(b);
  return win32() ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
};

// [{ file, offset, limit } | { file, unverifiable: true }] | null. null = unsupported runner
// or an unparseable transcript — treated as a total miss (fail closed).
export function parseReadCalls(text, runner, { cwd, readFile } = {}) {
  if (runner === "codex") return parseCodexReadCalls(text, cwd);
  if (runner === "cursor") return parseCursorReadCalls(text);
  if (runner === "antigravity") return parseAntigravityReadCalls(text, { cwd, readFile });
  if (runner !== "claude") return null;

  const reads = [];
  const resultOk = new Map();
  let sawAssistant = false;
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const t = raw.trim();
    if (!t.startsWith("{")) continue;
    let evt;
    try { evt = JSON.parse(t); } catch { continue; }
    if (evt.type === "assistant") {
      sawAssistant = true;
      for (const b of evt.message?.content || []) {
        if (b?.type === "tool_use" && b.name === "Read" && b.input?.file_path) {
          reads.push({ id: b.id, file: b.input.file_path, offset: Math.max(1, b.input.offset ?? 1), limit: b.input.limit ?? READ_DEFAULT_LINES });
        }
      }
    } else if (evt.type === "user") {
      for (const b of evt.message?.content || []) {
        if (b?.type === "tool_result" && b.tool_use_id !== undefined) resultOk.set(b.tool_use_id, b.is_error !== true);
      }
    }
  }
  if (!sawAssistant) return null;
  return reads.filter((r) => resultOk.get(r.id) === true).map(({ file, offset, limit }) => ({ file, offset, limit }));
}

export function resolveMustRead(entries, { cwd, substitute = (s) => s, readFile = (p) => readFileSync(p, "utf8"), platform = process.platform } = {}) {
  const required = [];
  const missed = [];
  const errors = [];
  // An index is read at coverage time, so the service never rewrote its Windows entries;
  // under WSL the leaf reads them at their mount path.
  const local = (p) => (platform === "win32" ? p : winToWsl(p));
  const resolvePath = (p) => (isAbsoluteish(p) ? local(p) : resolve(cwd || ".", p));

  const addFileEntry = (rawPath, lines) => {
    const sub = applySubstitute(rawPath, substitute, errors);
    if (sub === null) return;
    const path = resolvePath(sub);
    if (Array.isArray(lines)) {
      required.push({ path, ranges: normaliseRanges(lines), whole: false });
      return;
    }
    let n;
    try {
      const content = readFile(path);
      n = countLines(content);
    } catch (e) {
      const code = e.code || e.message;
      errors.push(`${path}: could not be read (${code}) — check the path`);
      missed.push(`${path} (unreadable: ${code})`);
      return;
    }
    if (n === 0) return;
    required.push({ path, ranges: [[1, n]], whole: true });
  };

  const expandIndex = (rawPath, lane, depth) => {
    const sub = applySubstitute(rawPath, substitute, errors);
    if (sub === null) return;
    const path = resolvePath(sub);
    let doc;
    try {
      doc = JSON.parse(readFile(path));
    } catch (e) {
      const code = e.code || e.message;
      errors.push(`index ${path}: could not be read (${code}) — check the path`);
      missed.push(`${path} (unreadable: ${code})`);
      return;
    }
    let subset = Array.isArray(doc.entries) ? doc.entries : [];
    if (lane !== undefined) {
      const lanes = Array.isArray(doc.lanes) ? doc.lanes : [];
      if (!Array.isArray(lanes[lane])) {
        errors.push(`index ${path}: lane ${lane} is out of range (${lanes.length} lane(s))`);
        missed.push(`${path} (lane ${lane} out of range)`);
        return;
      }
      subset = lanes[lane].map((i) => doc.entries[i]);
    }
    for (const e of subset) {
      if (e && typeof e === "object" && !Array.isArray(e) && e.index !== undefined) {
        errors.push(`index ${path}: entry '${e.index}' nests another index — an index may not nest an index`);
        missed.push(`${e.index} (nested index)`);
        continue;
      }
      handleEntry(e, depth + 1);
    }
  };

  function handleEntry(entry, depth = 0) {
    if (typeof entry === "string") { addFileEntry(entry, undefined); return; }
    if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      if (entry.index !== undefined) { expandIndex(entry.index, entry.lane, depth); return; }
      if (entry.path !== undefined) { addFileEntry(entry.path, entry.lines); return; }
    }
    errors.push(`mustRead entry is neither a string nor a {path}/{index} object: ${JSON.stringify(entry)}`);
  }

  for (const entry of entries || []) handleEntry(entry, 0);
  return { required, missed, errors };
}

const UNVERIFIABLE_NOTE = ` (unverifiable: output past the ${CODEX_MODEL_OUTPUT_BYTES}-byte codex cap — read one file per command)`;

export function checkCoverage(required, reads) {
  const missed = [];
  const gaps = [];
  let read = 0, missedItems = 0, creditedLines = 0;
  for (const item of required) {
    const mine = (reads || []).filter((r) => samePath(r.file, item.path));
    const windows = mine.filter((r) => !r.unverifiable).map((r) => [r.offset, r.offset + r.limit - 1]);
    const note = mine.some((r) => r.unverifiable) ? UNVERIFIABLE_NOTE : "";
    const merged = mergeIntervals(windows);
    const uncovered = [];
    for (const [a, b] of item.ranges) {
      const hole = subtract([a, b], merged);
      uncovered.push(...hole);
      creditedLines += b - a + 1 - hole.reduce((n, [s, e]) => n + e - s + 1, 0);
    }
    if (uncovered.length === 0) { read++; continue; }
    if (item.whole && windows.length === 0) {
      missed.push(item.path + note);
    } else {
      for (const [a, b] of uncovered) missed.push(`${item.path}:${a}-${b}${note}`);
    }
    gaps.push({ path: item.path, ranges: uncovered });
    missedItems++;
  }
  return {
    status: missed.length ? "incomplete" : "complete",
    required: required.length, read, missed, gaps, missedItems, creditedLines,
  };
}

export function uncoveredLines(gaps) {
  let n = 0;
  for (const { ranges } of gaps || []) for (const [a, b] of ranges || []) n += b - a + 1;
  return n;
}

export function computeCoverage(entries, reads, opts) {
  const resolved = resolveMustRead(entries, opts);
  const { required, uncoverable } = opts?.runner === "codex"
    ? codexCoverable(resolved.required, { platform: opts.platform })
    : { required: resolved.required, uncoverable: [] };
  const resolveMissed = resolved.missed;
  const errors = resolved.errors;
  const total = required.length + resolveMissed.length;
  if (reads === null) {
    const rendered = required.map((r) => r.path).concat(resolveMissed);
    return {
      status: "unparseable", required: total, read: 0, missed: rendered,
      gaps: required.map((r) => ({ path: r.path, ranges: r.ranges })), errors,
      missedItems: total, creditedLines: 0, uncoverable,
    };
  }
  const cov = checkCoverage(required, reads);
  const missed = [...cov.missed, ...resolveMissed];
  return {
    status: missed.length ? "incomplete" : "complete",
    required: total, read: cov.read, missed, gaps: cov.gaps, errors,
    missedItems: cov.missedItems + resolveMissed.length, creditedLines: cov.creditedLines, uncoverable,
  };
}

export function coverageErrorLines(gaps, { indexErrors = [], runner = "claude", platform = process.platform, readFile } = {}) {
  const lines = [];
  for (const { path, ranges } of gaps) {
    for (const [a, b] of ranges) {
      if (runner === "codex") {
        lines.push(...codexRangeLines(path, a, b, platform));
        continue;
      }
      if (runner === "antigravity") {
        lines.push(...antigravityRangeLines(path, a, b, { readFile }));
        continue;
      }
      for (let s = a; s <= b; s += READ_DEFAULT_LINES) {
        const e = Math.min(s + READ_DEFAULT_LINES - 1, b);
        lines.push(`${path} lines ${s}-${e}: Read offset ${s} limit ${e - s + 1}`);
      }
    }
  }
  for (const e of indexErrors) lines.push(e);
  if (lines.length > MAX_ERROR_LINES) return [...lines.slice(0, MAX_ERROR_LINES), `…and ${lines.length - MAX_ERROR_LINES} more`];
  return lines;
}

export function coverageRetryBlock(gaps, { indexErrors = [], runner = "claude", platform = process.platform, readFile } = {}) {
  const how = runner === "codex"
    ? "Run the command shown for each of the following, exactly as stated, one command per call"
    : runner === "cursor"
      ? "Call your read tool for each of the following with the path, offset and limit shown, exactly as stated"
      : runner === "antigravity"
        ? "Call read_file for each of the following with the Path, StartLine and EndLine shown, exactly as stated"
        : "Read each of the following with the Read tool, exactly as stated";
  return `You did not read everything this task requires. ${how}, then give your corrected answer:` +
    `\n  - ${coverageErrorLines(gaps, { indexErrors, runner, platform, readFile }).join("\n  - ")}`;
}

// ── helpers ───────────────────────────────────────────────────────────────────
export const TEMPLATE_RE = /\{\{(result|resultPath):([^}]*)\}\}/g;

function applySubstitute(rawPath, substitute, errors) {
  if (typeof rawPath !== "string" || !rawPath) {
    errors.push(`mustRead path must be a non-empty string (got ${JSON.stringify(rawPath)})`);
    return null;
  }
  let bad = null;
  for (const m of rawPath.matchAll(TEMPLATE_RE)) if (m[1] !== "resultPath") bad = m[0];
  if (bad) {
    errors.push(`only {{resultPath:<id>}} is substituted in mustRead — '${bad}' is not honoured`);
    return null;
  }
  return substitute(rawPath);
}

function normaliseRanges(pairs) {
  return (pairs || []).map(([a, b]) => [a, b]).sort((x, y) => x[0] - y[0] || x[1] - y[1]);
}

export function mergeIntervals(windows) {
  if (!windows.length) return [];
  const sorted = [...windows].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out = [sorted[0].slice()];
  for (let i = 1; i < sorted.length; i++) {
    const cur = out[out.length - 1];
    const [s, e] = sorted[i];
    if (s <= cur[1] + 1) cur[1] = Math.max(cur[1], e);
    else out.push([s, e]);
  }
  return out;
}

function subtract([a, b], merged) {
  const gaps = [];
  let cursor = a;
  for (const [s, e] of merged) {
    if (e < cursor) continue;
    if (s > b) break;
    if (s > cursor) gaps.push([cursor, Math.min(s - 1, b)]);
    cursor = Math.max(cursor, e + 1);
    if (cursor > b) break;
  }
  if (cursor <= b) gaps.push([cursor, b]);
  return gaps;
}
