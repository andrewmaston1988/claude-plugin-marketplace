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
  const plan = { manifestFiles: [path] };
  return { dir, env, path, plan, store: join(env.SWARM_HOME, "validated") };
}
const storeEntries = (w) => (existsSync(w.store) ? readdirSync(w.store) : []);
const edit = (w, body) => writeFileSync(w.path, JSON.stringify(body));
const cleanup = (w) => rmSync(w.dir, { recursive: true, force: true });

test("issueToken mints 12 lowercase hex chars", () => {
  const w = world();
  try {
    const token = issueToken(w.plan, null, w.env);
    ok(/^[0-9a-f]{12}$/.test(token), token);
  } finally {
    cleanup(w);
  }
});

test("issueToken stores one file keyed by validationKey, holding the token", () => {
  const w = world();
  try {
    const token = issueToken(w.plan, null, w.env);
    const key = validationKey(w.plan.manifestFiles, null);
    deepEqualFile(join(w.store, key), token);
    equal(storeEntries(w).length, 1, "one file per key");
  } finally {
    cleanup(w);
  }
});

test("a second preview of the same bytes overwrites the token; only the latest confirms", () => {
  const w = world();
  try {
    const first = issueToken(w.plan, null, w.env);
    const second = issueToken(w.plan, null, w.env);
    notEqual(first, second);
    equal(storeEntries(w).length, 1, "the store is keyed, not appended");
    equal(consumeToken(w.plan, null, first, w.env), false, "a superseded token is refused");
    equal(consumeToken(w.plan, null, second, w.env), true, "the latest token confirms");
  } finally {
    cleanup(w);
  }
});

test("consumeToken with the right token returns true and removes the file", () => {
  const w = world();
  try {
    const token = issueToken(w.plan, null, w.env);
    equal(consumeToken(w.plan, null, token, w.env), true);
    equal(storeEntries(w).length, 0, "a consumed token is gone");
  } finally {
    cleanup(w);
  }
});

test("a token confirms once: replaying it after consumption is refused", () => {
  const w = world();
  try {
    const token = issueToken(w.plan, null, w.env);
    equal(consumeToken(w.plan, null, token, w.env), true);
    equal(consumeToken(w.plan, null, token, w.env), false);
  } finally {
    cleanup(w);
  }
});

test("a wrong token is refused and leaves the stored token in place", () => {
  const w = world();
  try {
    const token = issueToken(w.plan, null, w.env);
    equal(consumeToken(w.plan, null, "000000000000", w.env), false);
    equal(storeEntries(w).length, 1, "a mismatch does not consume");
    equal(consumeToken(w.plan, null, token, w.env), true, "the right token still works afterwards");
  } finally {
    cleanup(w);
  }
});

test("confirming with no preview on record is refused", () => {
  const w = world();
  try {
    equal(consumeToken(w.plan, null, "abcdef012345", w.env), false);
  } finally {
    cleanup(w);
  }
});

test("a non-string token is refused even when a preview is on record", () => {
  const w = world();
  try {
    issueToken(w.plan, null, w.env);
    equal(consumeToken(w.plan, null, undefined, w.env), false);
    equal(consumeToken(w.plan, null, null, w.env), false);
  } finally {
    cleanup(w);
  }
});

test("editing the manifest bytes after a preview invalidates that token", () => {
  const w = world();
  try {
    const token = issueToken(w.plan, null, w.env);
    edit(w, { tasks: [{ id: "a", prompt: "y" }] });
    equal(consumeToken(w.plan, null, token, w.env), false, "different bytes are a different key");
  } finally {
    cleanup(w);
  }
});

test("a child manifest's bytes are part of the key", () => {
  const w = world();
  try {
    const child = join(w.dir, "child.json");
    writeFileSync(child, JSON.stringify({ tasks: [{ id: "c", prompt: "one" }] }));
    const plan = { manifestFiles: [w.path, child] };
    const token = issueToken(plan, null, w.env);
    writeFileSync(child, JSON.stringify({ tasks: [{ id: "c", prompt: "two" }] }));
    equal(consumeToken(plan, null, token, w.env), false);
  } finally {
    cleanup(w);
  }
});

test("args are canonicalised: the same keys reordered still confirm", () => {
  const w = world();
  try {
    const token = issueToken(w.plan, { a: "1", b: "2" }, w.env);
    equal(consumeToken(w.plan, { b: "2", a: "1" }, token, w.env), true);
  } finally {
    cleanup(w);
  }
});

test("a changed args value is a different key and refuses", () => {
  const w = world();
  try {
    const token = issueToken(w.plan, { a: "1", b: "2" }, w.env);
    equal(consumeToken(w.plan, { a: "1", b: "3" }, token, w.env), false);
  } finally {
    cleanup(w);
  }
});

test("the invoking cwd and a moved-in sibling dir are not part of the key", () => {
  const w = world();
  try {
    const token = issueToken(w.plan, null, w.env);
    mkdirSync(join(w.dir, "sub"), { recursive: true });
    const before = process.cwd();
    try {
      process.chdir(join(w.dir, "sub"));
      equal(consumeToken(w.plan, null, token, w.env), true);
    } finally {
      process.chdir(before);
    }
  } finally {
    cleanup(w);
  }
});

test("confirmLine names the ref, the args and the token in a pasteable command", () => {
  const line = confirmLine("m.json", { a: "1" }, "abcdef012345");
  ok(line.includes("swarm run m.json --args '{\"a\":\"1\"}' --confirm abcdef012345"), line);
});

test("confirmLine with an apostrophe in args still prints a pasteable command", () => {
  const line = confirmLine("m.json", { a: "it's" }, "abcdef012345");
  ok(line.includes(`--args '{"a":"it'\\''s"}' --confirm abcdef012345`), line);
});

test("confirmLine without args omits the --args flag", () => {
  const line = confirmLine("named", null, "abcdef012345");
  ok(line.includes("swarm run named --confirm abcdef012345"), line);
});

function deepEqualFile(path, token) {
  ok(existsSync(path), `token file ${path}`);
  equal(JSON.parse(readFileSync(path, "utf8")).token, token);
}
