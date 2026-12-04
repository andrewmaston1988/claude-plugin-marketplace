// Antigravity's half of the mustRead transcript check: parses `read_file` step_update
// events and bounds both credited windows and retry pages by Antigravity's per-read cap.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseJsonObjectLine } from "./jsonl.mjs";
import { isAbsoluteish } from "./roots.mjs";

export const ANTIGRAVITY_MAX_READ_LINES = 800;
export const ANTIGRAVITY_MAX_READ_BYTES = 46_080;

function lineByteSizes(path, readFile = (p) => readFileSync(p, "utf8")) {
  try {
    return (readFile(path).match(/[^\n]*\n|[^\n]+$/g) || [])
      .map((line) => Buffer.byteLength(line, "utf8"));
  } catch {
    return null;
  }
}

// Bound [start, end] to at most ANTIGRAVITY_MAX_READ_LINES lines and cumulative UTF-8 bytes
// <= ANTIGRAVITY_MAX_READ_BYTES so a dense file truncated by byte cap never credits unread tail lines.
function capReadEnd(start, requestedEnd, sizes) {
  const lineCapped = Math.min(requestedEnd, start + ANTIGRAVITY_MAX_READ_LINES - 1);
  if (!sizes) return lineCapped;
  const maxEnd = Math.min(lineCapped, sizes.length);
  let bytes = 0;
  let last = start - 1;
  for (let line = start; line <= maxEnd; line++) {
    const size = sizes[line - 1] ?? 0;
    if (bytes + size > ANTIGRAVITY_MAX_READ_BYTES) break;
    bytes += size;
    last = line;
  }
  return last;
}

// Completed `read_file` events carry `parameters.{Path,StartLine,EndLine}` and `output`
// ("<totalLines> lines, <bytes> bytes"). `output` reports whole-file line count even on
// ranged reads, so explicit `EndLine` takes precedence over `output`'s line count.
export function parseAntigravityReadCalls(text, { cwd, readFile } = {}) {
  const reads = [];
  const sizeCache = new Map();
  let sawStart = false;
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const evt = parseJsonObjectLine(raw);
    if (!evt) continue;
    if (evt.event === "init" || evt.event === "step_update" || evt.event === "result") sawStart = true;
    if (evt.event !== "step_update") continue;
    const su = evt.step_update;
    if (su?.step_type !== "tool" || su.tool_name !== "read_file" || su.state !== "DONE") continue;
    const info = su.tool_info;
    if (!info || info.error) continue;
    const params = info.parameters || {};
    const rawPath = params.Path ?? params.path;
    if (typeof rawPath !== "string" || !rawPath.trim()) continue;
    const file = isAbsoluteish(rawPath) ? rawPath : resolve(cwd || ".", rawPath);
    const start = Math.max(1, Number.isInteger(Number(params.StartLine)) && Number(params.StartLine) >= 1 ? Number(params.StartLine) : 1);
    const hasEnd = params.EndLine != null && Number.isInteger(Number(params.EndLine)) && Number(params.EndLine) >= start;
    let requestedEnd;
    if (hasEnd) {
      requestedEnd = Number(params.EndLine);
    } else {
      const m = /(\d+)\s+lines?\b/i.exec(String(info.output ?? ""));
      requestedEnd = m ? Number(m[1]) : start + ANTIGRAVITY_MAX_READ_LINES - 1;
    }
    if (requestedEnd < start) continue;
    if (!sizeCache.has(file)) sizeCache.set(file, lineByteSizes(file, readFile));
    const end = capReadEnd(start, requestedEnd, sizeCache.get(file));
    const limit = end - start + 1;
    if (limit > 0) reads.push({ file, offset: start, limit });
  }
  return sawStart ? reads : null;
}

// Split [a, b] into pages respecting both 800-line and 46,080-byte read_file caps.
export function antigravityRangeLines(path, a, b, { readFile } = {}) {
  const sizes = lineByteSizes(path, readFile);
  const out = [];
  let start = a;
  while (start <= b) {
    let end = Math.min(b, start + ANTIGRAVITY_MAX_READ_LINES - 1);
    if (sizes) {
      let bytes = 0;
      let fit = start - 1;
      for (let line = start; line <= end; line++) {
        const size = sizes[line - 1] ?? 0;
        if (fit >= start && bytes + size > ANTIGRAVITY_MAX_READ_BYTES) break;
        bytes += size;
        fit = line;
      }
      end = Math.max(start, fit);
    }
    out.push(`${path} lines ${start}-${end}: read_file Path "${path}" StartLine ${start} EndLine ${end}`);
    start = end + 1;
  }
  return out;
}
