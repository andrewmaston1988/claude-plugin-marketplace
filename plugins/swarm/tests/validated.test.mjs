// The confirm token store, exercised directly: issue on preview, consume on confirm.
// The store file is read as a filesystem fact; the CLI rows belong to cmd-run/cmd-validate.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, ok, notEqual } from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmp } from "./helpers/cli-fixture.mjs";
import { confirmLine, consumeToken, issueToken, validationKey } from "../src/validated.mjs";

// One manifest file in a fresh dir plus a throwaway SWARM_HOME, so the token store
// writes only under the test's own home.
function world(body = { tasks: [{ id: "a", prompt: "x" }] }) {
  const dir = tmp();
  const env = { SWARM_HOME: join(dir, "home") };
  const path = join(dir, "m.json");
  writeFileSync(path, JSON.stringify(body));
  return { dir, env, path, files: [path], store: join(env.SWARM_HOME, "validated") };
}
const keyOf = (w, args = null, files = w.files) => validationKey(files, args);
const storeEntries = (w) => (existsSync(w.store) ? readdirSync(w.store) : []);
const edit = (w, body) => writeFileSync(w.path, JSON.stringify(body));
const cleanup = (w) => rmSync(w.dir, { recursive: true, force: true });

test("issueToken mints 12 lowercase hex chars", () => {
  const w = world();
  try {
    const token = issueToken(keyOf(w), w.env);
    ok(/^[0-9a-f]{12}$/.test(token), token);
  } finally {
    cleanup(w);
  }
});

test("issueToken stores one file named by the key, holding the token", () => {
  const w = world();
  try {
    const token = issueToken(keyOf(w), w.env);
    equal(JSON.parse(readFileSync(join(w.store, keyOf(w)), "utf8")).token, token);
    equal(storeEntries(w).length, 1, "one file per key");
  } finally {
    cleanup(w);
  }
});

test("a second preview of the same key overwrites the token; only the latest confirms", () => {
  const w = world();
  try {
    const first = issueToken(keyOf(w), w.env);
    const second = issueToken(keyOf(w), w.env);
    notEqual(first, second);
    equal(storeEntries(w).length, 1, "the store is keyed, not appended");
    equal(consumeToken(keyOf(w), first, w.env), false, "a superseded token is refused");
    equal(consumeToken(keyOf(w), second, w.env), true, "the latest token confirms");
  } finally {
    cleanup(w);
  }
});

test("consumeToken with the right token returns true and removes the file", () => {
  const w = world();
  try {
    const token = issueToken(keyOf(w), w.env);
    equal(consumeToken(keyOf(w), token, w.env), true);
    equal(storeEntries(w).length, 0, "a consumed token is gone");
  } finally {
    cleanup(w);
  }
});

test("a token confirms once: replaying it after consumption is refused", () => {
  const w = world();
  try {
    const token = issueToken(keyOf(w), w.env);
    equal(consumeToken(keyOf(w), token, w.env), true);
    equal(consumeToken(keyOf(w), token, w.env), false);
  } finally {
    cleanup(w);
  }
});

test("a wrong token is refused and leaves the stored token in place", () => {
  const w = world();
  try {
    const token = issueToken(keyOf(w), w.env);
    equal(consumeToken(keyOf(w), "000000000000", w.env), false);
    equal(storeEntries(w).length, 1, "a mismatch does not consume");
    equal(consumeToken(keyOf(w), token, w.env), true, "the right token still works afterwards");
  } finally {
    cleanup(w);
  }
});

test("confirming with no preview on record is refused", () => {
  const w = world();
  try {
    equal(consumeToken(keyOf(w), "abcdef012345", w.env), false);
  } finally {
    cleanup(w);
  }
});

test("a non-string token is refused even when a preview is on record", () => {
  const w = world();
  try {
    issueToken(keyOf(w), w.env);
    equal(consumeToken(keyOf(w), undefined, w.env), false);
    equal(consumeToken(keyOf(w), null, w.env), false);
  } finally {
    cleanup(w);
  }
});

test("editing the manifest bytes after a preview invalidates that token", () => {
  const w = world();
  try {
    const token = issueToken(keyOf(w), w.env);
    edit(w, { tasks: [{ id: "a", prompt: "y" }] });
    equal(consumeToken(keyOf(w), token, w.env), false, "different bytes are a different key");
  } finally {
    cleanup(w);
  }
});

test("a child manifest's bytes are part of the key", () => {
  const w = world();
  try {
    const child = join(w.dir, "child.json");
    writeFileSync(child, JSON.stringify({ tasks: [{ id: "c", prompt: "one" }] }));
    const files = [w.path, child];
    const token = issueToken(keyOf(w, null, files), w.env);
    writeFileSync(child, JSON.stringify({ tasks: [{ id: "c", prompt: "two" }] }));
    equal(consumeToken(keyOf(w, null, files), token, w.env), false);
  } finally {
    cleanup(w);
  }
});

test("args are canonicalised: the same keys reordered share a key", () => {
  const w = world();
  try {
    const token = issueToken(keyOf(w, { a: "1", b: "2" }), w.env);
    equal(consumeToken(keyOf(w, { b: "2", a: "1" }), token, w.env), true);
  } finally {
    cleanup(w);
  }
});

test("a changed args value is a different key and refuses", () => {
  const w = world();
  try {
    const token = issueToken(keyOf(w, { a: "1", b: "2" }), w.env);
    equal(consumeToken(keyOf(w, { a: "1", b: "3" }), token, w.env), false);
  } finally {
    cleanup(w);
  }
});

test("the invoking cwd is not part of the key", () => {
  const w = world();
  try {
    const token = issueToken(keyOf(w), w.env);
    mkdirSync(join(w.dir, "sub"), { recursive: true });
    const before = process.cwd();
    try {
      process.chdir(join(w.dir, "sub"));
      equal(consumeToken(keyOf(w), token, w.env), true);
    } finally {
      process.chdir(before);
    }
  } finally {
    cleanup(w);
  }
});

test("confirmLine is the plan's confirm line: ref, args and token", () => {
  const line = confirmLine("m.json", { a: "1" }, "abcdef012345");
  equal(line, `confirm: swarm run m.json --args '{"a":"1"}' --confirm abcdef012345`);
});

test("confirmLine with an apostrophe in args still prints a pasteable command", () => {
  const line = confirmLine("m.json", { a: "it's" }, "abcdef012345");
  ok(line.includes(`--args '{"a":"it'\\''s"}' --confirm abcdef012345`), line);
});

test("confirmLine without args omits the --args flag", () => {
  equal(confirmLine("named", null, "abcdef012345"), "confirm: swarm run named --confirm abcdef012345");
});
