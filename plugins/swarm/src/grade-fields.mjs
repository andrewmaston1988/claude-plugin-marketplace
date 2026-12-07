// The grade-row field rules, in one home: the wordings, the token shape, the
// filler words, and the two field checks `validateRow` calls. Scores.mjs owns
// the numbers and the store; this file owns what a `domain` and a `task` ARE —
// so the skeleton builder and the validator cannot drift apart again.
// Deliberately imports nothing from scores.mjs: scores imports from here.

// `grade --init` marks every field to fill with <angle brackets>. An untouched
// one must never validate: "<lowercase ecosystem — e.g. godot>" is itself
// lowercase and non-empty, so the domain check alone would pass it.
export const PLACEHOLDER_RE = /^<.*>$/s;

// One lowercase token naming the kind the leaf worked in or the work it did;
// hyphens allowed inside. Composites ("rust+plans") are refused: nothing
// decomposes "rust+plans" back into rust.
export const TOKEN_RE = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;

export const DOMAIN_HINT = 'one lowercase token naming the language or ecosystem the leaf worked in — e.g. "rust", "godot", "node", "python", "docs"; not the repo, not the task, no "+" or "/"';
export const TASK_HINT = 'one lowercase token naming the kind of work the leaf did — e.g. "plan", "review", "implementation", "research", "test"; not the domain, not the subject';

// Words that name nothing in either field: the store once filled with the
// domain hint's own "this-repo" example, and any of these as a task says
// as little about the work as it says about the ecosystem.
export const NON_DOMAINS = new Set(["this-repo", "repo", "repository", "project", "codebase", "general", "misc", "mixed", "various", "other", "unknown", "none", "code"]);

// The closed domain list — a language or ecosystem, nothing else. `checkDomain`
// does NOT enforce membership: rows stored before the list, and values confirmed
// once with `grade --file --new-domain`, are valid for good. The CLI refuses a
// NEW value that is neither this list nor already in use; the message names all
// eleven, so keep the wording here where that message gets it.
export const DOMAINS = ["python", "node", "web", "rust", "android", "godot", "csharp", "shell", "docs", "visual", "research"];

// The one wording both `scores.mjs` and the skeleton quote. A domain names the
// language or ecosystem; padding is rejected, not trimmed away: `aggregate`
// filters on `===`, so a stored " godot " would match no query and never raise
// anything. Composites and repo/task words are refused.
export function checkDomain(row) {
  const domain = row?.domain;
  if (typeof domain !== "string" || !domain.trim() || PLACEHOLDER_RE.test(domain.trim())) {
    return [`domain: required, ${DOMAIN_HINT}`];
  }
  if (domain !== domain.toLowerCase().trim()) {
    return [`domain: must be lowercase with no surrounding whitespace (got ${JSON.stringify(domain)})`];
  }
  if (!TOKEN_RE.test(domain) || NON_DOMAINS.has(domain)) {
    return [`domain: ${JSON.stringify(domain)} is not a domain — ${DOMAIN_HINT}`];
  }
  return [];
}

// `task` is optional — rows written before the field have none, and requiring it
// would refuse a grader who has not heard of it. So absent (deleted, null or
// blank) is valid and means no task; a placeholder left as written is a grader
// who skipped the field without deciding to — deleting it is the decision the
// message asks for; everything else must be as lowercase and as single as a
// domain.
export function checkTask(row) {
  const task = row?.task;
  if (task === undefined || task === null) return [];
  if (typeof task !== "string") {
    return [`task: ${JSON.stringify(task)} is not a task — ${TASK_HINT}`];
  }
  if (!task.trim()) return []; // an emptied value reads as deleted
  if (PLACEHOLDER_RE.test(task.trim())) {
    return [`task: the untouched placeholder — fill it in or delete the field (${TASK_HINT})`];
  }
  if (task !== task.toLowerCase().trim()) {
    return [`task: must be lowercase with no surrounding whitespace (got ${JSON.stringify(task)})`];
  }
  if (!TOKEN_RE.test(task) || NON_DOMAINS.has(task)) {
    return [`task: ${JSON.stringify(task)} is not a task — ${TASK_HINT}`];
  }
  return [];
}

// Count of each distinct domain/task over the rows GIVEN — callers pass rows
// already deduped with `dedupe()`, so a re-graded leaf counts once. Missing or
// blank values count nothing (most rows predate the task field). Ordered
// most-used first, ties alphabetical, so what `grade --init` prints and stores
// as `inUse` is already in reading order.
export function fieldsInUse(rows) {
  return {
    domains: countField(rows, (r) => r?.domain),
    tasks: countField(rows, (r) => r?.task),
  };
}

function countField(rows, pick) {
  const counts = new Map();
  for (const r of rows || []) {
    const v = pick(r);
    if (typeof v !== "string" || !v) continue;
    counts.set(v, (counts.get(v) || 0) + 1);
  }
  return Object.fromEntries(
    [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])),
  );
}

// The value already in use that the caller most plausibly meant, or null: either
// the value is itself in use (nothing to warn about), or nothing lies within the
// cap. The cap is 1 edit for a token of 4 characters or fewer, 2 above that — at
// that range two edits turn a short token into an unrelated one (ruby→rust,
// go→js, mcp→cpp), so a suggestion there would teach a wrong convention. Equal
// distances break to the more-used token, then alphabetically.
export function nearestInUse(value, inUse) {
  if (typeof value !== "string" || !value.trim()) return null;
  const v = value.trim().toLowerCase();
  const candidates = Object.entries(inUse || {})
    .filter(([name, n]) => typeof name === "string" && name && (typeof n !== "number" || n > 0))
    .map(([name, n]) => ({ name, n: typeof n === "number" ? n : 0 }));
  if (candidates.some((c) => c.name === v)) return null;
  const cap = v.length <= 4 ? 1 : 2;
  let best = null;
  for (const { name, n } of candidates) {
    const d = editDistance(v, name);
    if (d > cap) continue;
    if (!best || d < best.d || (d === best.d && (n > best.n || (n === best.n && name.localeCompare(best.name) < 0)))) {
      best = { name, d, n };
    }
  }
  return best ? best.name : null;
}

function editDistance(a, b) {
  const m = a.length, n = b.length;
  let prev = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    const cur = new Array(n + 1);
    cur[0] = i;
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[n];
}
