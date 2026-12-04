// What a codex leaf can actually be shown: the cap on the output the model sees, the page
// arithmetic that keeps a required range inside it, the read plan a leaf is handed up
// front, and the transcript parser that credits shell reads from codex exec JSONL.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseJsonObjectLine } from "./jsonl.mjs";
import { isAbsoluteish } from "./roots.mjs";
import { countLines } from "./coverage-cursor.mjs";

// Codex middle-truncates a command's output before the MODEL sees it, so
// `aggregated_output` (the event field) is not what the model read: inside this
// budget it arrived whole, past it only as the first and last halves.
export const CODEX_MODEL_OUTPUT_BYTES = 40_000;

export function codexWindowedRead(path, a, b, platform = process.platform) {
  return platform === "win32"
    ? `@(Get-Content -LiteralPath '${path.replace(/'/g, "''")}')[${a - 1}..${b - 1}]`
    : `sed -n '${a},${b}p' '${path.replace(/'/g, String.fromCharCode(39, 92, 39, 39))}'`;
}

// Per-line EMITTED bytes — the line's own bytes plus the EOL the reader puts back on it.
// On win32 PowerShell emits CRLF, so a range sized in source bytes can arrive past the cap.
function codexLineSizes(path, platform) {
  const eol = platform === "win32" ? 1 : 0;
  try {
    return (readFileSync(path, "utf8").match(/[^\n]*\n|[^\n]+$/g) || [])
      .map((line) => Buffer.byteLength(line, "utf8") + eol);
  } catch {
    return [];
  }
}

function codexRanges(path, start, end, platform = process.platform, sizes = codexLineSizes(path, platform)) {
  const eol = platform === "win32" ? 1 : 0;
  const ranges = [];
  let first = start, bytes = 0;
  for (let line = start; line <= end; line++) {
    const size = sizes[line - 1] ?? eol;
    if (bytes && bytes + size > CODEX_MODEL_OUTPUT_BYTES) {
      ranges.push([first, line - 1]);
      first = line;
      bytes = 0;
    }
    bytes += size;
  }
  if (first <= end) ranges.push([first, end]);
  return ranges;
}

export function codexRangeLines(path, a, b, platform = process.platform, sizes = codexLineSizes(path, platform)) {
  return codexRanges(path, a, b, platform, sizes)
    .map(([start, end]) => `${path} lines ${start}-${end}: ${codexWindowedRead(path, start, end, platform)}`);
}

// A required line over the cap can never be shown whole by ANY codex command, so it leaves
// the requirement and is reported as uncoverable.
export function codexCoverable(required, { platform = process.platform } = {}) {
  const coverable = [];
  const uncoverable = [];
  for (const item of required || []) {
    const sizes = codexLineSizes(item.path, platform);
    const kept = [];
    const excluded = [];
    for (const [a, b] of item.ranges) {
      let keep = null, drop = null;
      for (let line = a; line <= b; line++) {
        const size = sizes[line - 1];
        if (size !== undefined && size > CODEX_MODEL_OUTPUT_BYTES) {
          if (keep !== null) { kept.push([keep, line - 1]); keep = null; }
          if (drop === null) drop = line;
        } else {
          if (drop !== null) { excluded.push([drop, line - 1]); drop = null; }
          if (keep === null) keep = line;
        }
      }
      if (keep !== null) kept.push([keep, b]);
      if (drop !== null) excluded.push([drop, b]);
    }
    if (!kept.length) { uncoverable.push({ path: item.path, ranges: item.ranges }); continue; }
    if (excluded.length) uncoverable.push({ path: item.path, ranges: excluded });
    coverable.push({ ...item, ranges: kept });
  }
  return { required: coverable, uncoverable };
}

export function codexReadPlan(required, { platform = process.platform } = {}) {
  const lines = [];
  const sizesByPath = new Map();
  for (const { path, ranges } of required || []) {
    if (!sizesByPath.has(path)) sizesByPath.set(path, codexLineSizes(path, platform));
    const sizes = sizesByPath.get(path);
    for (const [a, b] of ranges) lines.push(...codexRangeLines(path, a, b, platform, sizes));
  }
  return lines;
}

export function splitReadPlan(lines) {
  const parts = [];
  let part = [];
  let bytes = 0;
  for (const line of lines || []) {
    const size = Buffer.byteLength(line, "utf8") + 2;
    if (part.length && bytes + size > CODEX_MODEL_OUTPUT_BYTES) { parts.push(part); part = []; bytes = 0; }
    part.push(line);
    bytes += size;
  }
  if (part.length) parts.push(part);
  return parts;
}

// ── codex transcript parser ───────────────────────────────────────────────────
const CODEX_SHELLS = new Set(["cmd", "powershell", "pwsh", "bash", "sh"]);
const PRE_SWITCHES = String.raw`(?:\s+-(?:noprofile|noninteractive|nologo)|\s+-executionpolicy\s+\S+)*`;
const SHELL_CALL_RE = new RegExp(
  String.raw`^\s*(?:"([^"]*)"|'([^']*)'|(\S+))${PRE_SWITCHES}\s+(\/c|-c|-lc|-command)\s+([\s\S]*)$`, "i");

function codexShellPayload(command) {
  const m = SHELL_CALL_RE.exec(command);
  if (!m) return null;
  const exe = (m[1] ?? m[2] ?? m[3] ?? "").replace(/\.(exe|cmd|bat|com)$/i, "").split(/[\\/]/).pop().toLowerCase();
  if (!CODEX_SHELLS.has(exe)) return null;
  return shellWord(m[5].trim()) || null;
}

// Codex records the argv POSIX-quoted, so one argument arrives as concatenated
// segments: `'…'` verbatim, `"…"` with only \" \\ \$ \` escaped. No `$` expansion.
// An unterminated quote cannot be reconstructed → null.
function shellWord(arg) {
  let out = "";
  for (let i = 0; i < arg.length; i++) {
    if (arg[i] === "'") {
      const end = arg.indexOf("'", i + 1);
      if (end === -1) return null;
      out += arg.slice(i + 1, end);
      i = end;
    } else if (arg[i] === '"') {
      let j = i + 1;
      for (; j < arg.length && arg[j] !== '"'; j++) {
        if (arg[j] === "\\" && '"\\$`'.includes(arg[j + 1] ?? "x")) j++;
        out += arg[j];
      }
      if (j >= arg.length) return null;
      i = j;
    } else out += arg[i];
  }
  return out;
}

function resolveJoinPaths(pipeline, vars) {
  let unknown = false;
  const out = pipeline.replace(/\(\s*Join-Path\s+\$(\w+)\s+(?:'([^']*)'|"([^"]*)")\s*\)/gi, (_, name, sq, dq) => {
    const base = vars.get(name.toLowerCase());
    if (base === undefined) { unknown = true; return ""; }
    const sep = base.includes("\\") ? "\\" : "/";
    return `"${base.replace(/[\\/]+$/, "")}${sep}${(sq ?? dq).replace(/^[\\/]+/, "")}"`;
  });
  return unknown ? null : out;
}

function codexPipelines(payload) {
  const out = [];
  let cur = "", quote = null;
  for (const ch of payload) {
    if (quote) { if (ch === quote) quote = null; }
    else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "&" || ch === ";" || ch === "\n") { out.push(ch === "\n" ? cur.replace(/\r$/, "") : cur); cur = ""; continue; }
    cur += ch;
  }
  out.push(cur);
  return out;
}

const codexTokens = (pipeline) => pipeline.match(/"[^"]*"|'[^']*'|\S+/g) || [];
const unquote = (s) => String(s ?? "").replace(/\\?["']/g, "");

function codexWindowedSpec(pipeline) {
  const m = /^@\(\s*Get-Content\s+(?:-LiteralPath\s+)?("([^"]*)"|'((?:[^']|'')*)'|(\S+))\s*\)\s*\[\s*(\d+)\s*\.\.\s*(\d+)\s*\]$/i
    .exec(pipeline.trim().replace(/\\"/g, '"'));
  if (!m) return null;
  const from = Number(m[5]), to = Number(m[6]);
  if (to < from) return null;
  return { path: m[2] ?? m[3]?.replace(/''/g, "'") ?? m[4], a: from + 1, b: to + 1 };
}

function codexReadSpec(pipeline) {
  const windowed = codexWindowedSpec(pipeline);
  if (windowed) return windowed;
  const toks = codexTokens(pipeline);
  if (toks.length < 2) return null;
  const cmd = unquote(toks[0]).split(/[\\/]/).pop().toLowerCase();
  const rest = toks.slice(1).map(unquote);
  const firstPath = (...skip) => rest.find((t, i) => !skip.includes(i) && !t.startsWith("-"));
  if (cmd === "sed") {
    const i = rest.indexOf("-n");
    const m = /^(\d+),(\d+)p$/.exec(rest[i + 1] ?? "");
    if (i === -1 || !m || !firstPath(i + 1)) return null;
    return { path: firstPath(i + 1), a: Number(m[1]), b: Number(m[2]) };
  }
  if (cmd === "head") {
    const i = rest.indexOf("-n");
    const n = Number(rest[i + 1]);
    if (i === -1 || !Number.isInteger(n) || n < 1 || !firstPath(i + 1)) return null;
    return { path: firstPath(i + 1), a: 1, b: n };
  }
  if (cmd === "get-content") {
    const i = rest.findIndex((t) => /^-totalcount$/i.test(t));
    if (i !== -1) {
      const n = Number(rest[i + 1]);
      const path = firstPath(i, i + 1);
      return Number.isInteger(n) && n >= 1 && path ? { path, a: 1, b: n } : null;
    }
    if (rest.some((t) => /^-(head|tail|first|last)$/i.test(t))) return null;
  } else if (cmd !== "type" && cmd !== "cat") return null;
  const path = firstPath();
  return path ? { path, a: 1, b: Infinity } : null;
}

function codexPath(raw, cwd) {
  const cleaned = unquote(raw).replace(/\\{2,}/g, "\\").replace(/^\\+(?=[A-Za-z]:)/, "");
  return isAbsoluteish(cleaned) ? cleaned : resolve(cwd || ".", cleaned);
}

function codexWindows(output, spec) {
  const whole = spec.b === Infinity;
  const bytes = Buffer.from(output, "utf8");
  if (bytes.length <= CODEX_MODEL_OUTPUT_BYTES) {
    const limit = Math.min(whole ? Infinity : spec.b - spec.a + 1, countLines(output));
    return limit > 0 ? [{ offset: spec.a, limit }] : [];
  }
  const half = CODEX_MODEL_OUTPUT_BYTES / 2;
  const count = (s) => (s.match(/\n/g) || []).length;
  const head = count(bytes.subarray(0, half).toString("utf8"));
  const tail = Math.max(0, count(bytes.subarray(bytes.length - half).toString("utf8")) - 1);
  const end = whole ? countLines(output) : spec.b;
  const windows = [];
  if (head > 0) windows.push({ offset: spec.a, limit: head });
  if (tail > 0) windows.push({ offset: end - tail + 1, limit: tail });
  return windows;
}

export function parseCodexReadCalls(text, cwd) {
  const reads = [];
  let sawStart = false;
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const evt = parseJsonObjectLine(raw);
    if (!evt) continue;
    if (evt.type === "thread.started" || evt.type === "turn.started") { sawStart = true; continue; }
    if (evt.type !== "item.completed") continue;
    const item = evt.item;
    if (item?.type !== "command_execution" || item.exit_code !== 0) continue;
    const payload = codexShellPayload(String(item.command || ""));
    if (!payload) continue;
    const specs = [];
    const vars = new Map();
    let emitters = 0;
    // A pipe or an output redirect means the model saw another program's output or a
    // file's, never this one's. `2>&1` merges streams and is neither, so it is stripped
    // BEFORE the chain split — the `&` inside it would otherwise cut the command in two.
    for (const statement of codexPipelines(payload.replace(/\d*>&\d+/g, ""))) {
      const pipeline = statement.trim();
      if (!pipeline) continue;
      const assign = /^\$(\w+)\s*=\s*([\s\S]*)$/.exec(pipeline);
      if (assign) {
        const lit = /^(?:'([^']*)'|"([^"$]*)")$/.exec(assign[2].trim());
        if (lit) vars.set(assign[1].toLowerCase(), lit[1] ?? lit[2]);
        else vars.delete(assign[1].toLowerCase());
        continue;
      }
      emitters++;
      if (pipeline.includes("|") || pipeline.includes(">")) continue;
      const resolved = resolveJoinPaths(pipeline, vars);
      const spec = resolved && codexReadSpec(resolved);
      if (spec && !/^[$(]/.test(unquote(spec.path))) specs.push(spec);
    }
    if (!specs.length) continue;
    const output = String(item.aggregated_output ?? "");
    if (emitters > 1 && Buffer.byteLength(output, "utf8") > CODEX_MODEL_OUTPUT_BYTES) {
      for (const spec of specs) reads.push({ file: codexPath(spec.path, cwd), unverifiable: true });
      continue;
    }
    for (const spec of specs) {
      for (const w of codexWindows(output, spec)) {
        reads.push({ file: codexPath(spec.path, cwd), offset: w.offset, limit: w.limit });
      }
    }
  }
  return sawStart ? reads : null;
}
