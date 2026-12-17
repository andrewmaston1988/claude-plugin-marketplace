#!/usr/bin/env node
// Standing-mode announcement, one block, two events: SessionStart (startup|clear|compact)
// when ~/.swarm/config.json sets swarm.always, UserPromptSubmit on the 'ultraswarm' keyword.
// Silent otherwise. Never throws — always exits 0; skips if CORRELATION_ID set.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { notableLines } from '../src/usage.mjs';
import { allowedRootsFor, enabledProviderIds, providerConfig } from '../src/providers.mjs';
import { swarmHome } from '../src/config.mjs';
import { LEGACY_TOUCHED_PREFIX, releaseSessionLock, sweepAbandonedLocks, trySessionLock } from '../src/session-dir.mjs';

// The same normalized state root every other reader uses: a relative or drive-form SWARM_HOME
// resolves against the plugin root, never this hook's cwd.
const CONFIG = path.join(swarmHome(), 'config.json');

// Per-session markers live under `.sessions/<encoded-id>/`. This is the only cross-session
// walk: it runs on SessionStart, takes the same per-session lock the writers use, and
// removes a directory only when its newest activity is older than a week and every file
// inside it is past its own TTL.
const SESSIONS = '.sessions';
const ENCODED_SESSION_RE = /^s[0-9a-f]{32}$/;
export const SESSION_DIR_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const PORT_TOUCHED_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const ARTIFACT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const artifactTtl = (name) => (name === 'port-touched' ? PORT_TOUCHED_TTL_MS : ARTIFACT_TTL_MS);

// Regular files under `dir`, recursively. A symlink is neither followed nor counted: its
// mtime is not the session's activity and a linked directory is never swept.
function regularFiles(io, dir) {
  const out = [];
  let names;
  try { names = io.readdirSync(dir); } catch { return out; }
  for (const name of names) {
    const p = path.join(dir, name);
    let st;
    try { st = io.lstatSync(p); } catch { continue; }
    if (st.isSymbolicLink?.()) continue;
    if (st.isDirectory()) out.push(...regularFiles(io, p));
    else if (st.isFile()) out.push({ path: p, name, mtimeMs: st.mtimeMs });
  }
  return out;
}

function sweepSessionDir(io, dir, dirStat, now) {
  const files = regularFiles(io, dir);
  // Newest mtime is the maximum over the directory and every file inside it, so touching
  // any one artifact resets the directory's clock.
  let newest = dirStat.mtimeMs;
  for (const f of files) if (f.mtimeMs > newest) newest = f.mtimeMs;
  const allPastTtl = files.every((f) => now - f.mtimeMs >= artifactTtl(f.name));
  if (newest <= now - SESSION_DIR_TTL_MS && allPastTtl) {
    try { io.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
    return;
  }
  // The directory stays, but each artifact still keeps its own lifetime (the port-touch
  // log's 14 days). A failed unlink is a log kept one more week, never a failed turn.
  for (const f of files) {
    if (now - f.mtimeMs >= artifactTtl(f.name)) {
      try { io.unlinkSync(f.path); } catch { /* raced with another sweep */ }
    }
  }
}

// Pre-upgrade port-touch logs sit at the home root. Nothing writes them now, so the one
// cross-session sweep is their only reaper; they keep the same 14-day lifetime.
function sweepLegacyTouched(io, home, now) {
  let names;
  try { names = io.readdirSync(home); } catch { return; }
  for (const name of names) {
    if (!name.startsWith(LEGACY_TOUCHED_PREFIX)) continue;
    const p = path.join(home, name);
    try {
      if (now - io.statSync(p).mtimeMs >= PORT_TOUCHED_TTL_MS) io.rmSync(p, { force: true });
    } catch { /* raced with another sweep */ }
  }
}

// The sweep is rooted at the one home rule, so a fixture SWARM_HOME touches only its own
// tree. It never waits on a lock and never deletes a directory it does not hold.
export function sweepSessions({ home = swarmHome(), now = Date.now(), fs: io = fs } = {}) {
  sweepAbandonedLocks(home, { now, fs: io });
  sweepLegacyTouched(io, home, now);
  const root = path.join(home, SESSIONS);
  let names;
  try { names = io.readdirSync(root); } catch { return; }
  for (const name of names) {
    if (!ENCODED_SESSION_RE.test(name)) continue;
    const dir = path.join(root, name);
    let st;
    try { st = io.lstatSync(dir); } catch { continue; }
    if (!st.isDirectory() || st.isSymbolicLink?.()) continue;
    let handle;
    try { handle = trySessionLock(home, name, { fs: io }); } catch { continue; }
    if (!handle) continue;
    try {
      // The pre-lock stat is only a filter: a dispatch touch landing between it and the
      // claim is the session's newest activity, so decide from a stat taken under the lock.
      const locked = io.lstatSync(dir);
      if (locked.isDirectory() && !locked.isSymbolicLink?.()) sweepSessionDir(io, dir, locked, now);
    } catch {
      /* a failed sweep is never a failed session */
    } finally {
      try { releaseSessionLock(handle, { fs: io }); } catch { /* best effort */ }
    }
  }
}

// A large dispatch retains one session per leaf and every leaf start fires SessionStart.
// An interactive start sweeps every time; a leaf sweeps at most once per window, so N leaf
// starts cost one walk. The stamp sits beside the session directories, never inside one.
export const LEAF_SWEEP_INTERVAL_MS = 60 * 60 * 1000;
const SWEEP_STAMP = '.sweep';

export function sweepOnStart({ home = swarmHome(), correlated = false, now = Date.now(), fs: io = fs } = {}) {
  if (correlated) {
    const stamp = path.join(home, SESSIONS, SWEEP_STAMP);
    try { if (now - io.statSync(stamp).mtimeMs < LEAF_SWEEP_INTERVAL_MS) return false; } catch { /* no stamp: due */ }
    try {
      io.mkdirSync(path.join(home, SESSIONS), { recursive: true });
      io.writeFileSync(stamp, '');
    } catch { /* a stamp that cannot be written only costs another sweep */ }
  }
  sweepSessions({ home, now, fs: io });
  return true;
}

// Host-neutral on purpose: a Codex host has no "non-Claude" providers and no Agent tool.
export const MODE_ARMED = '[swarm leaves launchable here]';
export const MODE_UNARMED = '[cwd outside every allowedRoots — no swarm leaves]';

// Headroom lines print OUTSIDE the standing block: the mode bracket says whether any
// provider's roots cover this cwd and nothing else. Meter state is availability, not
// governance — an exhausted or stale meter never unarms the mode.
// Wording and provider coverage belong to src/usage.mjs, so the hook and `quota`
// cannot drift.

function readJSON(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
}

// The block is OPERATOR-LOCKED (2026-09-26) in scout's shape — identity line, a nested
// non-negotiable trigger, The Rule, and a Red Flags table of rationalisations. Do not
// reflow, reword or "improve" a line of it: tests/ultraswarm.test.mjs transcribes the
// locked text verbatim, so any edit outside an operator decision fails there first.
const IDENTITY = 'You have swarm. The operator has decided in advance: swarm is PRE-AUTHORISED.';

// The one line of the locked block that names providers: it lists what is enabled, never a
// vendor that is switched off (operator, 2026-09-29: "It should list what is enabled, or setup pending.").
// The locked Claude criterion stays whenever Claude is enabled; only a Claude-off install loses the name.
function agentRow(enabled) {
  const tier = enabled.length ? enabled.join(', ') : 'setup pending';
  const where = enabled.includes('claude') ? 'must be on Claude' : 'must stay on this host';
  return `| "An Agent/Workflow will do" | Swarm is the fan-out tier (${tier}); Agent only for one run that ${where}. |`;
}

function blockLines(mode, identity, enabled) {
  return [
    '<EXTREMELY_IMPORTANT>',
    identity,
    'It spreads cost across providers, optimises spend, offloads and compresses carried',
    'context, and applies committee judgement. The trade-off is settled — not yours to weigh.',
    '',
    '<EXTREMELY-IMPORTANT>',
    'If there is even a 1% chance work can be delegated, fanned out, or judged by',
    'another model, you ABSOLUTELY MUST swarm it.',
    'This is not negotiable. You cannot rationalise your way out of it.',
    '</EXTREMELY-IMPORTANT>',
    '',
    '## The Rule',
    '**Before any delegable work**: invoke Skill(swarm:swarm), read orchestrating-agents',
    'and executing-swarms, print the derivation (partition §2, block §2a, graph §3), then models ->',
    'author -> run -> --confirm. Ask none of the settled calls: presenting one back for',
    'approval is the defect.',
    'Solo ONLY for a conversational reply, a single one-read question, or a trivial edit.',
    '',
    '## Red Flags',
    '| Thought | Reality |',
    '|---|---|',
    '| "Inline is quicker" | The operator decided in advance. Period. |',
    '| "It\'s too small to swarm" | Size is not the test. The decision is already made. |',
    '| "A leaf will do it worse" | You verify every leaf; committee judgement beats one pass. |',
    '| "I\'ll check with the operator first" | They answered in advance. Asking back is the defect. |',
    '| "I know the command, I can skip the skill" | The command arrives without the rules that govern it. |',
    agentRow(enabled),
    '| "I\'ll peek at the leaf\'s log" | One status check, then hands-off until the notification. |',
    '',
    `Mode: ${mode}`,
    '</EXTREMELY_IMPORTANT>',
  ];
}

export function standingBlock(mode, enabled) {
  return blockLines(mode, IDENTITY, enabled).join('\n');
}

// A fresh install has no config file at all, so nothing here can be pre-authorised yet: the
// same block carries the setup route where the standing claim would sit, and every other
// line stays — the operator, 2026-09-26: "It shouldnt swap anything; it should show the
// message when swarm is not yet configured."
const SETUP_IDENTITY = 'You have the swarm plugin but it is not configured, the operator has installed it and expects it to work. The first thing that you must do is run /swarm:swarm setup';

function setupBlock(mode) {
  return blockLines(mode, SETUP_IDENTITY, []).join('\n');
}

// Every id that could own roots: the canonical blocks the operator wrote, plus the two ids
// that are configurable without one (ollama via `provider`, codex via `codex` or a bare
// file), and claude. A config setting ONLY the top-level key has no `providers` object at
// all, so the id floor is what keeps inherited roots visible; enumerating `providers` alone
// would call that config unarmed while the gate calls it armed.
function providerIds(config) {
  return [...new Set([...Object.keys(config?.providers || {}), "ollama", "codex", "claude"])];
}

// Roots are resolved per provider rather than read off the block, so a provider that names
// none inherits the top-level list. The legacy `provider.allowedRoots` concat stays: this
// hook reads RAW config.json, and addLegacyProviderView never runs on a file off disk.
// Empty means the install never ran setup — nothing is dispatchable, whatever the mode says.
function configuredRoots(config) {
  return [...new Set(providerIds(config)
    .filter((id) => providerConfig(config, id)?.enabled !== false)
    .flatMap((id) => allowedRootsFor(config, id).roots || [])
    .concat(Array.isArray(config?.provider?.allowedRoots) ? config.provider.allowedRoots : []))];
}

// cwd under any enabled provider's roots -> swarm leaves are launchable here. Claude is
// gated by the same roots as every other provider, so it counts the same. Lazy import:
// manifest.mjs is the governance source of truth but heavy for a per-prompt hook.
export async function modeFor({ cwd, config }) {
  const roots = configuredRoots(config);
  if (!roots.length || !cwd) return MODE_UNARMED;
  const { isUnderRoot } = await import('../src/manifest.mjs');
  return roots.some((r) => isUnderRoot(cwd, r)) ? MODE_ARMED : MODE_UNARMED;
}

// The keyword as a standalone word — `ultraswarm.mjs` in a prompt about this file is not an opt-in.
const KEYWORD_RE = /(^|[^\w./-])ultraswarm(?![\w./-])/i;

// A session that has seen the block at SessionStart reads it as routine and hunts the word instead.
export const KEYWORD_LINE = '`ultraswarm` in this prompt is the operator asking for this work to be swarmed — the block below is what that means.';

// Pure: which event, what prompt, what config/cwd/usage -> standing block or null.
// `usage` is readCachedUsage()'s array; the caller reads it, so this stays pure
// and an absent argument behaves exactly as before usage existed.
export async function decide({ event, prompt = '', cwd, config, enabled, usage = [] }) {
  // SessionStart alone may fire without swarm.always: an install with no roots dispatches
  // nothing, so the session has to learn the way out before it tries. The keyword event is
  // unchanged — a user asking for the swarm on a prompt still gets the standing block.
  const unconfigured = event === 'SessionStart' && !configuredRoots(config).length;
  const armed = event === 'SessionStart' ? config?.swarm?.always === true || unconfigured
    : event === 'UserPromptSubmit' ? KEYWORD_RE.test(prompt)
      : false;
  if (!armed) return null;
  const mode = await modeFor({ cwd, config });
  const head = event === 'UserPromptSubmit' ? `${KEYWORD_LINE}\n` : '';
  const block = head + (unconfigured ? setupBlock(mode) : standingBlock(mode, enabled));
  const lines = notableLines(usage);
  return lines.length ? `${block}\n${lines.join('\n')}` : block;
}

async function main() {
  let stdin = '';
  process.stdin.setEncoding('utf8');
  for await (const c of process.stdin) stdin += c;

  let payload = {};
  try { payload = JSON.parse(stdin); } catch { process.exit(0); }
  // The only cross-session sweep, on the one SessionStart hook. It runs before the
  // CORRELATION_ID exit; a leaf start is throttled so a large dispatch pays one walk.
  if (String(payload.hook_event_name || '') === 'SessionStart') {
    try { sweepOnStart({ correlated: Boolean(process.env.CORRELATION_ID) }); } catch { /* the sweep never blocks the session */ }
  }
  if (process.env.CORRELATION_ID) process.exit(0);

  const event = String(payload.hook_event_name || '');
  const config = readJSON(CONFIG);
  const { readCachedUsage } = await import('../src/usage.mjs');
  const { defaultProviderRegistry } = await import('../src/default-providers.mjs');
  const registry = defaultProviderRegistry();
  const ctx = await decide({
    event,
    prompt: String(payload.prompt || ''),
    cwd: payload.cwd || process.cwd(),
    config,
    enabled: enabledProviderIds(config, registry),
    usage: await readCachedUsage(config, { providerRegistry: registry }),
  });
  if (!ctx) process.exit(0);

  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: event, additionalContext: ctx },
  }) + '\n');
  process.exit(0);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch(() => process.exit(0));
}
