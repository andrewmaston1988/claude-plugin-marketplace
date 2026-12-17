#!/usr/bin/env node
// Standing-mode announcement, one block, two events: SessionStart (startup|clear|compact)
// when ~/.swarm/config.json sets swarm.always, UserPromptSubmit on the 'ultraswarm' keyword.
// Silent otherwise. Never throws — always exits 0; skips if CORRELATION_ID set.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { enabledProviderIds } from '../src/providers.mjs';
import { swarmHome } from '../src/config.mjs';
import { LEGACY_TOUCHED_PREFIX, releaseSessionLock, sweepAbandonedLocks, trySessionLock } from '../src/session-dir.mjs';
import { decide, modeFor, standingBlock, KEYWORD_LINE, MODE_ARMED, MODE_UNARMED } from '../src/standing.mjs';
export { decide, modeFor, standingBlock, KEYWORD_LINE, MODE_ARMED, MODE_UNARMED };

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

function readJSON(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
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
