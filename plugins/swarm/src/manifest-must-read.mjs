// `mustRead`: the shape of a leaf's declared reading list, and the separate
// platform-independent check that its runner's transcript can prove it.

import { TEMPLATE_RE, TRANSCRIPT_RUNNERS } from "./coverage.mjs";
import { transcriptRunner } from "./dispatch.mjs";
import { toPhysical } from "./path-map.mjs";
import { isWindowsPath } from "./wsl/paths.mjs";

// More `mustRead` entries than this is an authoring mistake — use an index entry.
export const MUST_READ_MAX_ENTRIES = 500;
const KNOWN_MUST_READ_KEYS = new Set(["path", "lines", "index", "lane"]);

// The same path inside the snapshot of the repo it is under (the longest physical prefix), or unchanged.
function intoSnapshot(map, physical) {
  let best = null;
  for (const entry of map) {
    if (!entry.snapshot || !(physical === entry.physical || physical.startsWith(`${entry.physical}/`))) continue;
    if (!best || entry.physical.length > best.physical.length) best = entry;
  }
  return best ? best.snapshot + physical.slice(best.physical.length) : physical;
}

// Under a map, a Windows path in a mustRead entry names the physical file the leaf reads. A leaf with
// no tree reads its repo's snapshot, so a path under a snapshotted repo names the file there instead.
const mapperFor = (map, hasTree) => (s) => (hasTree ? toPhysical(map, s) : intoSnapshot(map, toPhysical(map, s)));

// Off-map the list is returned as authored.
export function mapMustReadPaths(mustRead, map, { hasTree = true } = {}) {
  if (map === null) return mustRead;
  const mapPath = mapperFor(map, hasTree);
  return mustRead.map((entry) => {
    if (typeof entry === "string") return mapPath(entry);
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
    if (typeof entry.path === "string") return { ...entry, path: mapPath(entry.path) };
    if (typeof entry.index === "string") return { ...entry, index: mapPath(entry.index) };
    return entry;
  });
}

// Under a map, a check element that is a whole Windows path names the file where the engine runs the
// check, by the mustRead rule. Any other element is left as written.
export function mapCheckArgv(check, map, { hasTree = true } = {}) {
  if (map === null) return [...check];
  const mapPath = mapperFor(map, hasTree);
  return check.map((arg) => (typeof arg === "string" && isWindowsPath(arg) ? mapPath(arg) : arg));
}

// mustRead shape validation only — the runner check is a
// separate platform-independent pass. Entries are string paths, {path,lines?}
// or {index,lane?}; {{resultPath:<id>}} is the only template, and its id must
// be a declared dependency, the same rule prompts obey.
export function validateMustRead(rawTasks, errors, label) {
  for (const t of rawTasks) {
    if (t.mustRead === undefined) continue;
    const l = label(t);
    // A manifest node is already reported by MANIFEST_BANNED_KEYS; compute and
    // integrate nodes spawn no leaf either, so there is no transcript to check.
    if (t.compute !== undefined || t.integrate !== undefined) {
      errors.push(`${l}: mustRead needs a leaf — this node spawns none`);
      continue;
    }
    if (t.manifest !== undefined) continue; // banned-key path owns the message
    if (!Array.isArray(t.mustRead)) {
      errors.push(`${l}: mustRead must be an array of entries — e.g. ["src/a.mjs", {"path": "b.mjs", "lines": [[1, 200]]}]`);
      continue;
    }
    if (t.mustRead.length === 0) {
      errors.push(`${l}: mustRead is empty — it would prove nothing yet read as complete; list the files the leaf must Read, or drop the field`);
      continue;
    }
    if (t.mustRead.length > MUST_READ_MAX_ENTRIES) {
      errors.push(`${l}: mustRead has ${t.mustRead.length} entries, over the ${MUST_READ_MAX_ENTRIES} limit — declare an index entry ({"index": "<path>"}) the engine expands at check time instead`);
    }
    const deps = new Set(t.after || []);
    const checkTemplate = (s, what) => {
      for (const m of String(s).matchAll(TEMPLATE_RE)) {
        if (m[1] !== "resultPath") {
          errors.push(`${l}: only {{resultPath:<id>}} is substituted in mustRead — '${m[0]}' is not honoured`);
        } else if (!deps.has(m[2])) {
          errors.push(`${l}: mustRead ${what} references {{resultPath:${m[2]}}} but '${m[2]}' is not a declared dependency — add '${m[2]}' to after`);
        }
      }
    };
    const checkLines = (lines) => {
      if (!Array.isArray(lines)) { errors.push(`${l}: mustRead lines must be an array of [start, end] integer pairs`); return; }
      for (const pair of lines) {
        if (!Array.isArray(pair) || pair.length !== 2 || !Number.isInteger(pair[0]) || !Number.isInteger(pair[1])) {
          errors.push(`${l}: mustRead lines must be [start, end] integer pairs (got ${JSON.stringify(pair)})`);
        } else if (pair[0] > pair[1]) {
          errors.push(`${l}: mustRead range [${pair[0]}, ${pair[1]}] has start > end`);
        }
      }
    };
    for (const entry of t.mustRead) {
      if (typeof entry === "string") {
        if (!entry) errors.push(`${l}: mustRead path must be a non-empty string`);
        else checkTemplate(entry, "path");
        continue;
      }
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        errors.push(`${l}: mustRead entry must be a string path or a {path}/{index} object (got ${JSON.stringify(entry)})`);
        continue;
      }
      for (const k of Object.keys(entry)) {
        if (!KNOWN_MUST_READ_KEYS.has(k)) errors.push(`${l}: unknown key '${k}' in mustRead entry — known keys: ${[...KNOWN_MUST_READ_KEYS].join(", ")}`);
      }
      if (entry.path !== undefined && entry.index !== undefined) {
        errors.push(`${l}: a mustRead entry has both path and index — use one`);
      } else if (entry.path !== undefined) {
        if (typeof entry.path !== "string" || !entry.path) errors.push(`${l}: mustRead path must be a non-empty string`);
        else checkTemplate(entry.path, "path");
        if (entry.lines !== undefined) checkLines(entry.lines);
      } else if (entry.index !== undefined) {
        if (typeof entry.index !== "string" || !entry.index) errors.push(`${l}: mustRead index must be a non-empty path string`);
        else checkTemplate(entry.index, "index");
        if (entry.lane !== undefined && (!Number.isInteger(entry.lane) || entry.lane < 0)) {
          errors.push(`${l}: mustRead lane must be a non-negative integer (got ${JSON.stringify(entry.lane)})`);
        }
      } else {
        errors.push(`${l}: a mustRead entry must name a path or an index`);
      }
    }
  }
}

// The runner check: mustRead is proven from the leaf's own transcript, which
// coverage.mjs parses for TRANSCRIPT_RUNNERS only — a launch wrapper's unknown
// stdout has nothing to read. Takes `io` for signature parity with
// checkCommandLineLengths but deliberately does NOT gate on io.platform: an
// unsupported runner is rejected everywhere, not just on Windows.
export function validateMustReadRunners(tasks, cfg, io, errors, label, providerRegistry) {
  for (const t of tasks) {
    if (!Array.isArray(t.mustRead)) continue;
    const runner = transcriptRunner(t, cfg, providerRegistry);
    if (!TRANSCRIPT_RUNNERS.has(runner)) {
      errors.push(
        `${label(t)}: mustRead is checked from the leaf's own transcript; runner '${runner}' is not supported — ` +
        `run this task on a Claude, :cloud or codex model, or drop mustRead`);
    }
  }
  validateResultPathReads(tasks, cfg, errors, label, providerRegistry);
}

// A prompt handed {{resultPath:<dep>}} must mustRead it — nothing else proves the
// leaf opened it. Lives here because the exemption needs the task's runner.
export function validateResultPathReads(tasks, cfg, errors, label, providerRegistry) {
  for (const t of tasks) {
    if (typeof t.prompt !== "string" || !t.prompt) continue;
    // compute/integrate nodes spawn no leaf; a manifest node expands into its child.
    if (t.compute !== undefined || t.integrate !== undefined || t.manifest !== undefined) continue;
    // Only TRANSCRIPT_RUNNERS can prove a read at all, so demanding mustRead
    // elsewhere would ask for exactly what the runner check then rejects.
    if (!TRANSCRIPT_RUNNERS.has(transcriptRunner(t, cfg, providerRegistry))) continue;
    const handed = new Set();
    for (const m of t.prompt.matchAll(TEMPLATE_RE)) if (m[1] === "resultPath") handed.add(m[2]);
    if (!handed.size) continue;
    // An index doc expands and substitutes at check time, so a token may live
    // inside it — unreadable here, satisfiable there.
    if (t.mustRead?.some((e) => e && typeof e === "object" && !Array.isArray(e) && e.index !== undefined)) continue;
    const covered = new Set();
    for (const entry of Array.isArray(t.mustRead) ? t.mustRead : []) {
      const s = typeof entry === "string" ? entry : entry && typeof entry === "object" && !Array.isArray(entry) ? entry.path : undefined;
      if (typeof s !== "string") continue;
      for (const m of s.matchAll(TEMPLATE_RE)) if (m[1] === "resultPath") covered.add(m[2]);
    }
    const l = label(t);
    const deps = new Set(t.after || []);
    // An undeclared id is already refused; advising a mustRead entry for it would too.
    for (const id of handed) {
      if (covered.has(id) || !deps.has(id)) continue;
      errors.push(
        `${l}: the prompt hands this leaf {{resultPath:${id}}} but mustRead never names it — ` +
        `nothing proves the leaf opened it. Add it: "mustRead": ["{{resultPath:${id}}}"]`);
    }
  }
}
