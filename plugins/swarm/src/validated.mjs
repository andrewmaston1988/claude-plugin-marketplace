// The confirm token store: `validate` issues a one-shot token for the exact bytes and
// args it checked, and `run` must present it back to dispatch. The token lives under the
// swarm home keyed by the same hash that covers the bytes, so a preview replaces the
// previous token for those bytes and a successful confirm consumes it.
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { swarmHome } from "./config.mjs";
import { canonicalize } from "./manifest.mjs";

function validatedDir(env = process.env) {
  return join(swarmHome(env), "validated");
}

function tokenPath(key, env = process.env) {
  return join(validatedDir(env), key);
}

// The raw bytes of the manifest and of every child manifest it loads, in load
// order, plus the canonicalised args. Nothing the engine DERIVES goes in: a
// resolved effort moves with models-cache.json, a default resultsDir with the
// sibling run dirs, a task cwd with the invoking directory — none of those are
// what the author wrote, so none of them may move the key.
export function validationKey(files, args = null) {
  const h = createHash("sha256");
  for (const file of files) {
    const bytes = readFileSync(file);
    // Length-prefixed: two short files must never collide with one long one.
    h.update(`${bytes.length}\n`);
    h.update(bytes);
  }
  h.update(JSON.stringify(canonicalize(args)));
  return h.digest("hex");
}

// 12 hex chars (48 bits) is enough to stop a stale or guessed token being replayed by
// accident; it is not a secret, the store file itself is the gate.
function mintToken() {
  return randomBytes(6).toString("hex");
}

// Written tmp-then-rename so a reader never sees a half-written token, and a crash
// mid-preview leaves the previous token intact rather than a truncated file.
function writeAtomic(path, text) {
  mkdirSync(join(path, ".."), { recursive: true });
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, path);
}

// `validate`'s preview path. Each preview overwrites the token for these bytes+args, so
// only the most recent preview's token can confirm.
export function issueToken(plan, args = null, env = process.env) {
  const key = validationKey(plan.manifestFiles, args);
  const token = mintToken();
  writeAtomic(tokenPath(key, env), JSON.stringify({ token, issuedAt: new Date().toISOString() }) + "\n");
  return token;
}

// `run`'s confirm path. True only when the presented token matches the stored one; a
// successful match consumes it, so the same confirm cannot dispatch twice. A mismatch
// leaves the stored token in place.
export function consumeToken(plan, args, token, env = process.env) {
  const path = tokenPath(validationKey(plan.manifestFiles, args), env);
  if (!existsSync(path)) return false;
  let stored;
  try {
    stored = JSON.parse(readFileSync(path, "utf8")).token;
  } catch {
    return false;
  }
  if (typeof token !== "string" || token !== stored) return false;
  rmSync(path, { force: true });
  return true;
}

// The line `validate` prints to tell the operator the exact command that confirms
// these bytes. Args are included so the pasted command re-derives the same key.
export function confirmLine(ref, args, token) {
  // POSIX single-quote escaping, so an apostrophe in an args value survives the paste.
  const shown = args ? `${ref} --args '${JSON.stringify(args).replace(/'/g, "'\\''")}'` : ref;
  return `swarm: confirm with \`swarm run ${shown} --confirm ${token}\``;
}
