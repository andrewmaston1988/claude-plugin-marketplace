import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, match, notEqual, ok, throws } from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensurePluginCopy, pluginIdentity } from "../src/wsl/plugin-copy.mjs";

function fixtures() {
  const dir = mkdtempSync(join(tmpdir(), "swarm-plugin-copy-"));
  const src = join(dir, "src");
  mkdirSync(join(src, "scripts"), { recursive: true });
  writeFileSync(join(src, "package.json"), '{"version": "1.2.3"}\n');
  writeFileSync(join(src, "scripts", "swarm.mjs"), "export {};\n");
  return { dir, src, root: join(dir, "plugin") };
}

test("a half plugin copy is redone", () => {
  const { src, root } = fixtures();
  const partial = join(root, "1.2.3");
  mkdirSync(partial, { recursive: true });
  writeFileSync(join(partial, "stale.txt"), "left by an interrupted copy\n");

  const copy = ensurePluginCopy(src, "1.2.3", root);

  equal(copy, partial);
  ok(existsSync(join(copy, "scripts", "swarm.mjs")));
  ok(existsSync(join(copy, ".swarm-copy-complete")));
  equal(existsSync(join(copy, "stale.txt")), false);
});

test("a version that escapes the copy root is refused and nothing beside it is deleted", () => {
  const { dir, src, root } = fixtures();
  const sentinel = join(dir, "sentinel.txt");
  writeFileSync(sentinel, "keep\n");

  throws(() => ensurePluginCopy(src, "../x", root), /the plugin version must be a plain version string/);
  throws(() => ensurePluginCopy(src, "..", root), /the plugin version must be a plain version string/);

  equal(readFileSync(sentinel, "utf8"), "keep\n");
});

test("a complete copy is reused, not recopied", () => {
  const { src, root } = fixtures();
  const copy = ensurePluginCopy(src, "1.2.3", root);
  writeFileSync(join(copy, "marker-from-first-copy.txt"), "kept\n");

  const again = ensurePluginCopy(src, "1.2.3", root);

  equal(again, copy);
  equal(readFileSync(join(copy, "marker-from-first-copy.txt"), "utf8"), "kept\n");
});

test("a completed copy is never removed by a second ensurePluginCopy", () => {
  const { dir, src, root } = fixtures();
  const copy = ensurePluginCopy(src, "1.2.3", root);
  writeFileSync(join(copy, "scripts", "swarm.mjs"), "export const running = true;\n");
  const other = join(dir, "other");
  mkdirSync(other);
  writeFileSync(join(other, "package.json"), '{"version": "1.2.3"}\n');

  equal(ensurePluginCopy(other, "1.2.3", root), copy);

  ok(existsSync(join(copy, ".swarm-copy-complete")));
  equal(readFileSync(join(copy, "scripts", "swarm.mjs"), "utf8"), "export const running = true;\n");
});

test("no temp directory is left beside the copy", () => {
  const { src, root } = fixtures();
  const partial = join(root, "1.2.3");
  mkdirSync(partial, { recursive: true });
  writeFileSync(join(partial, "stale.txt"), "left by an interrupted copy\n");

  ensurePluginCopy(src, "1.2.3", root);
  ensurePluginCopy(src, "1.2.3", root);

  deepEqual(readdirSync(root), ["1.2.3"]);
});

test("a failed copy leaves no temp directory beside the copy", () => {
  const { dir, root } = fixtures();

  throws(() => ensurePluginCopy(join(dir, "missing"), "1.2.3", root));

  deepEqual(readdirSync(root), []);
});

test("pluginIdentity is the version and twelve hex digits, and an unchanged tree keeps it", () => {
  const { src } = fixtures();
  const identity = pluginIdentity(src);
  match(identity, /^1\.2\.3\+[0-9a-f]{12}$/);
  equal(pluginIdentity(src), identity);
});

test("a file whose content or mtime changes gives a new identity", () => {
  const { src } = fixtures();
  const before = pluginIdentity(src);

  writeFileSync(join(src, "scripts", "swarm.mjs"), "export const edited = true;\n");
  const edited = pluginIdentity(src);
  notEqual(edited, before);

  const later = new Date(Date.now() + 60_000);
  utimesSync(join(src, "scripts", "swarm.mjs"), later, later);
  notEqual(pluginIdentity(src), edited);
});

test(".git and node_modules changes do not move the identity", () => {
  const { src } = fixtures();
  mkdirSync(join(src, ".git", "objects"), { recursive: true });
  writeFileSync(join(src, ".git", "HEAD"), "ref: refs/heads/main\n");
  mkdirSync(join(src, "node_modules", "dep"), { recursive: true });
  writeFileSync(join(src, "node_modules", "dep", "index.js"), "module.exports = {};\n");
  const before = pluginIdentity(src);

  writeFileSync(join(src, ".git", "HEAD"), "ref: refs/heads/other\n");
  writeFileSync(join(src, ".git", "objects", "pack.idx"), "changed\n");
  writeFileSync(join(src, "node_modules", "dep", "index.js"), "module.exports = { changed: true };\n");

  equal(pluginIdentity(src), before);
});

test("ensurePluginCopy accepts the identity as its version", () => {
  const { src, root } = fixtures();
  const identity = pluginIdentity(src);

  equal(ensurePluginCopy(src, identity, root), join(root, identity));
  ok(existsSync(join(root, identity, ".swarm-copy-complete")));
});
